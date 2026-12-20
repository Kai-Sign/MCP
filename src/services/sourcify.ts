/**
 * Level 1 source: Sourcify (sourcify.dev), the open source-verification repository.
 *
 *  - Verified contract ABI + NatSpec (`@notice`) → decode calls to contracts that have no
 *    curated ERC-7730 descriptor anywhere. The ABI is proven to match the deployed
 *    bytecode, but nobody curated how it should be displayed, so this is "review" only.
 *  - Signature database (api.4byte.sourcify.dev) → candidate function signatures for an
 *    unknown selector, preferring ones that belong to a verified contract. Used by the
 *    Level 3 (AI) fallback.
 *
 * Endpoint shapes are parsed defensively; any failure means "not found", never a guess.
 */

import { id as keccakId } from 'ethers';
import type { ABIEntry, ABIInput, ContractMetadata } from './metadata-service.js';

type Json = Record<string, unknown>;
type Fetcher = (url: string) => Promise<Response>;

const FETCH_TIMEOUT_MS = 8000;
const TTL_MS = 60 * 60 * 1000;

export interface VerifiedContract {
  match: string;
  name?: string;
  abi: ABIEntry[];
  notices: Record<string, string>;
  implementations: string[];
}

export interface SignatureCandidate {
  signature: string;
  verified: boolean;
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function inputType(input: ABIInput): string {
  if (!input.type.startsWith('tuple')) return input.type;
  return `(${(input.components ?? []).map(inputType).join(',')})${input.type.slice(5)}`;
}

export function abiSignature(entry: ABIEntry): string {
  return `${entry.name}(${(entry.inputs ?? []).map(inputType).join(',')})`;
}

/**
 * Functions taking dynamic `bytes` can carry an embedded call (multicall, execute,
 * permit-and-call …). Rendering only the outer call would hide it, so these are left
 * to KaiSign recursive rules or the AI fallback, which is told to look inside.
 */
function carriesOpaqueBytes(entry: ABIEntry): boolean {
  const walk = (inputs: ABIInput[] = []): boolean => inputs.some(i =>
    /^bytes(\[\d*\])*$/.test(i.type) || (i.type.startsWith('tuple') && walk(i.components)));
  return walk(entry.inputs);
}

export class Sourcify {
  private contracts = new Map<string, { at: number; value: Promise<VerifiedContract | null> }>();
  private signatures = new Map<string, { at: number; value: Promise<SignatureCandidate[]> }>();

  constructor(
    private readonly serverUrl = (process.env.SOURCIFY_SERVER_URL ?? 'https://sourcify.dev/server').replace(/\/+$/, ''),
    private readonly signatureUrl = (process.env.SOURCIFY_SIGNATURE_URL ?? 'https://api.4byte.sourcify.dev').replace(/\/+$/, ''),
    private readonly fetcher: Fetcher = url => fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { accept: 'application/json' } })
  ) {}

  private memo<T>(map: Map<string, { at: number; value: Promise<T> }>, key: string, load: () => Promise<T>, fallback: T): Promise<T> {
    const hit = map.get(key);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
    const value = load().catch(error => {
      map.delete(key);
      console.error('[Sourcify]', (error as Error).message);
      return fallback;
    });
    map.set(key, { at: Date.now(), value });
    return value;
  }

  getVerifiedContract(chainId: number, address: string): Promise<VerifiedContract | null> {
    const key = `${chainId}:${address.toLowerCase()}`;
    return this.memo(this.contracts, key, async () => {
      const url = `${this.serverUrl}/v2/contract/${chainId}/${address}?fields=abi,userdoc,compilation,proxyResolution`;
      const response = await this.fetcher(url);
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`contract lookup HTTP ${response.status}`);
      const body = await response.json() as Json;
      const match = typeof body.match === 'string' ? body.match : undefined;
      if (!match || !Array.isArray(body.abi)) return null;
      const userdoc = isObject(body.userdoc) && isObject(body.userdoc.methods) ? body.userdoc.methods : {};
      const notices: Record<string, string> = {};
      for (const [sig, doc] of Object.entries(userdoc)) {
        if (isObject(doc) && typeof doc.notice === 'string') notices[sig] = doc.notice;
      }
      const proxy = isObject(body.proxyResolution) ? body.proxyResolution : {};
      const implementations = Array.isArray(proxy.implementations)
        ? proxy.implementations.map(i => (isObject(i) ? i.address : undefined)).filter((a): a is string => typeof a === 'string')
        : [];
      const compilation = isObject(body.compilation) ? body.compilation : {};
      return { match, name: typeof compilation.name === 'string' ? compilation.name : undefined, abi: body.abi as ABIEntry[], notices, implementations };
    }, null);
  }

  /** Candidate signatures for a 4-byte selector, verified-contract ones first. */
  lookupSelector(selector: string): Promise<SignatureCandidate[]> {
    const key = selector.toLowerCase();
    return this.memo(this.signatures, key, async () => {
      const response = await this.fetcher(`${this.signatureUrl}/signature-database/v1/lookup?function=${key}&filter=true`);
      if (!response.ok) throw new Error(`signature lookup HTTP ${response.status}`);
      const body = await response.json() as Json;
      const result = isObject(body.result) && isObject(body.result.function) ? body.result.function : {};
      const list = Array.isArray(result[key]) ? result[key] as unknown[] : [];
      return list
        .filter(isObject)
        .map(item => ({ signature: String(item.name ?? ''), verified: item.hasVerifiedContract === true, filtered: item.filtered === true }))
        .filter(c => c.signature && !c.filtered && keccakId(c.signature).slice(0, 10) === key)
        .map(({ signature, verified }) => ({ signature, verified }))
        .sort((a, b) => Number(b.verified) - Number(a.verified));
    }, []);
  }

  /**
   * Metadata the decoder can render from a verified ABI: every function the ABI declares
   * (minus opaque-bytes ones), with the NatSpec notice as the intent when present.
   * Follows Sourcify's proxy resolution to the implementation ABI.
   */
  async metadataFor(chainId: number, address: string, selector?: string): Promise<ContractMetadata | null> {
    let verified = await this.getVerifiedContract(chainId, address);
    if (verified?.implementations.length) {
      const impl = await this.getVerifiedContract(chainId, verified.implementations[verified.implementations.length - 1]);
      if (impl) verified = { ...impl, implementations: verified.implementations };
    }
    if (!verified) return null;

    const abi: ABIEntry[] = [];
    const formats: Record<string, unknown> = {};
    for (const entry of verified.abi) {
      if (entry.type !== 'function' || !entry.name || carriesOpaqueBytes(entry)) continue;
      const signature = abiSignature(entry);
      abi.push(entry);
      formats[signature] = { intent: verified.notices[signature] ?? entry.name };
    }
    if (selector && !abi.some(e => keccakId(abiSignature(e)).slice(0, 10) === selector.toLowerCase())) return null;
    if (!abi.length) return null;

    return {
      context: { contract: { address: address.toLowerCase(), chainId, name: verified.name, abi } } as ContractMetadata['context'],
      metadata: { name: verified.name } as ContractMetadata['metadata'],
      display: { formats } as ContractMetadata['display'],
      _source: 'sourcify',
      _sourceRef: `sourcify ${verified.match}`
    };
  }
}

export const sourcify = new Sourcify();
