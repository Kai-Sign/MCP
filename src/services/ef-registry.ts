/**
 * Level 1 source: the Ethereum Foundation ERC-7730 clear-signing registry
 * (github.com/ethereum/clear-signing-erc7730-registry).
 *
 * The registry publishes `index.calldata.json`, which maps `eip155:<chainId>:<address>`
 * to the descriptor file for that contract. Descriptors (v2 schema) carry no ABI: the
 * format keys are human-readable signatures such as
 * `approve(address spender, uint256 amount)`, so this module builds the ABI from those
 * keys and rewrites the descriptor into the shape the KaiSign decoder already renders.
 *
 * Descriptors are reviewed through pull requests on GitHub but are NOT bound to an
 * on-chain attestation, so anything rendered from here is shown as "review", never "safe".
 */

import { FunctionFragment } from 'ethers';
import type { ABIEntry, ContractMetadata, FieldDefinition } from './metadata-service.js';

type Json = Record<string, unknown>;
type Fetcher = (url: string) => Promise<Response>;

const DEFAULT_REPO = 'ethereum/clear-signing-erc7730-registry';
const INDEX_TTL_MS = 6 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8000;
const MAX_INCLUDE_DEPTH = 3;

export function publicSourcesEnabled(): boolean {
  return !/^(0|false|off|no)$/i.test(process.env.KAISIGN_PUBLIC_SOURCES ?? '');
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Deep merge where `override` wins; arrays are replaced, not concatenated. */
function deepMerge(base: Json, override: Json): Json {
  const out: Json = { ...base };
  for (const [key, value] of Object.entries(override)) {
    out[key] = isObject(value) && isObject(out[key]) ? deepMerge(out[key] as Json, value) : value;
  }
  return out;
}

function stripHash(path: string): string {
  return path.startsWith('#.') ? path.slice(2) : path;
}

function joinPath(parent: string | undefined, child: string | undefined): string | undefined {
  if (!child) return parent ? stripHash(parent) : undefined;
  if (child.startsWith('@.') || child.startsWith('$.')) return child;
  const c = stripHash(child);
  if (!parent) return c;
  const p = stripHash(parent);
  return c.startsWith('[') ? `${p}${c}` : `${p}.${c}`;
}

function resolveRef(field: Json, definitions: Json): Json {
  const ref = typeof field.$ref === 'string' ? field.$ref : undefined;
  const name = ref?.match(/^\$\.display\.definitions\.([\w-]+)$/)?.[1];
  if (!name || !isObject(definitions[name])) return field;
  const { $ref: _ignored, ...rest } = field;
  return deepMerge(definitions[name] as Json, rest);
}

/**
 * Flatten v2 nested field groups (`{ path: "params", fields: [...] }`) into the flat
 * `path` list the decoder resolves, and resolve `$ref` definitions.
 */
function flattenFields(fields: unknown, definitions: Json, parent?: string): FieldDefinition[] {
  if (!Array.isArray(fields)) return [];
  const out: FieldDefinition[] = [];
  for (const raw of fields) {
    if (!isObject(raw)) continue;
    const field = resolveRef(raw, definitions);
    const path = joinPath(parent, typeof field.path === 'string' ? field.path : undefined);
    if (Array.isArray(field.fields)) {
      out.push(...flattenFields(field.fields, definitions, path));
      continue;
    }
    if (!path) continue;
    const params = isObject(field.params) ? { ...field.params } : undefined;
    if (params && typeof params.tokenPath === 'string') params.tokenPath = stripHash(params.tokenPath);
    out.push({ ...(field as unknown as FieldDefinition), path, ...(params ? { params } : {}) });
  }
  return out;
}

function abiFromSignature(key: string): ABIEntry | null {
  if (!key.includes('(')) return null;
  try {
    const fragment = FunctionFragment.from(`function ${key}`);
    return JSON.parse(fragment.format('json')) as ABIEntry;
  } catch {
    return null;
  }
}

/**
 * Turn an EF registry descriptor into decoder-ready metadata. Functions whose display
 * embeds another call (`format: "calldata"`) are dropped: rendering only the outer call
 * would hide the inner one, so those fall through to KaiSign (recursive rules) or AI.
 */
export function normalizeErc7730Descriptor(descriptor: Json, chainId: number, address: string, ref?: string): ContractMetadata | null {
  const display = isObject(descriptor.display) ? descriptor.display : {};
  const definitions = isObject(display.definitions) ? display.definitions : {};
  const formatsIn = isObject(display.formats) ? display.formats : {};
  const context = isObject(descriptor.context) ? descriptor.context : {};
  const contract = isObject(context.contract) ? context.contract : {};
  const metadata = isObject(descriptor.metadata) ? descriptor.metadata : {};

  const declaredAbi = Array.isArray(contract.abi) ? contract.abi as ABIEntry[] : [];
  const abi: ABIEntry[] = [...declaredAbi];
  const formats: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(formatsIn)) {
    if (!isObject(value)) continue;
    const fields = flattenFields(value.fields, definitions);
    if (fields.some(f => f.format === 'calldata')) continue;
    formats[key] = { ...value, fields };
    if (!declaredAbi.length) {
      const entry = abiFromSignature(key);
      if (entry) abi.push(entry);
    }
  }
  if (!Object.keys(formats).length || !abi.length) return null;

  const name = (metadata.contractName ?? context.$id ?? metadata.owner) as string | undefined;
  return {
    context: { contract: { address, chainId, name, abi } } as ContractMetadata['context'],
    metadata: { ...metadata, name: (metadata.name as string | undefined) ?? name } as ContractMetadata['metadata'],
    display: { formats } as ContractMetadata['display'],
    _source: 'ef-registry',
    _sourceRef: ref
  };
}

export class EfRegistry {
  private index?: { at: number; map: Record<string, string> };
  private indexLoad?: Promise<Record<string, string>>;
  private descriptors = new Map<string, Promise<ContractMetadata | null>>();

  constructor(
    private readonly baseUrl = `https://raw.githubusercontent.com/${process.env.KAISIGN_EF_REGISTRY_REPO ?? DEFAULT_REPO}/${process.env.KAISIGN_EF_REGISTRY_REF ?? 'master'}/`,
    private readonly fetcher: Fetcher = url => fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  ) {}

  private async json(path: string): Promise<Json> {
    const response = await this.fetcher(new URL(path, this.baseUrl).toString());
    if (!response.ok) throw new Error(`EF registry ${path}: HTTP ${response.status}`);
    return await response.json() as Json;
  }

  private async loadIndex(): Promise<Record<string, string>> {
    if (this.index && Date.now() - this.index.at < INDEX_TTL_MS) return this.index.map;
    this.indexLoad ??= this.json('index.calldata.json').then(raw => {
      const map: Record<string, string> = {};
      for (const [key, value] of Object.entries(raw)) {
        if (typeof value === 'string') map[key.toLowerCase()] = value;
      }
      this.index = { at: Date.now(), map };
      return map;
    }).finally(() => { this.indexLoad = undefined; });
    return this.indexLoad;
  }

  /** Load a descriptor and its `includes` chain (paths are relative to the including file). */
  private async loadDescriptor(path: string, depth = 0): Promise<Json> {
    const descriptor = await this.json(path);
    const include = typeof descriptor.includes === 'string' ? descriptor.includes : undefined;
    if (!include || depth >= MAX_INCLUDE_DEPTH) return descriptor;
    const includePath = new URL(include, new URL(path, 'https://x/')).pathname.slice(1);
    const base = await this.loadDescriptor(includePath, depth + 1);
    const { includes: _ignored, ...rest } = descriptor;
    return deepMerge(base, rest);
  }

  async has(chainId: number, address: string): Promise<boolean> {
    const index = await this.loadIndex();
    return Boolean(index[`eip155:${chainId}:${address.toLowerCase()}`]);
  }

  async lookup(chainId: number, address: string): Promise<ContractMetadata | null> {
    const key = `eip155:${chainId}:${address.toLowerCase()}`;
    const cached = this.descriptors.get(key);
    if (cached) return cached;
    const pending = (async () => {
      const path = (await this.loadIndex())[key];
      if (!path) return null;
      return normalizeErc7730Descriptor(await this.loadDescriptor(path), chainId, address.toLowerCase(), path);
    })().catch(error => {
      this.descriptors.delete(key);
      console.error('[EfRegistry]', (error as Error).message);
      return null;
    });
    this.descriptors.set(key, pending);
    return pending;
  }
}

export const efRegistry = new EfRegistry();
