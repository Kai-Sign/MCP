/**
 * Three rendering levels for the clear-signing approval screen (docs/RENDERING_LEVELS.md):
 *
 *   Level 1  Public registries  Ethereum Foundation ERC-7730 registry, then Sourcify-verified ABI
 *   Level 2  KaiSign registry   KaiSign metadata (on-chain attested → the only "safe" verdict)
 *   Level 3  AI translation     selector decoded via Sourcify signatures + AI explanation
 *
 * Levels 1 and 2 are resolved inside MetadataService (so nested calls get them too);
 * this module labels the result and assembles Level 3 plus the "submit metadata" offer
 * when nothing could decode the call.
 */

import { formatEther } from 'ethers';
import { clearSignTransaction } from '../tools/clear-sign-transaction.js';
import { formatPlain } from '../cli.js';
import {
  aiExplainer, buildTranslationPrompt, decodeBySelector,
  type AiExplanation, type SelectorDecode, type TranslationInput
} from './ai-explainer.js';
import type { ContractSummary } from '../tools/signing-policy.js';

export type Verdict = 'safe' | 'review' | 'reject';
/** 0 = nothing to decode (plain transfer or deployment) */
export type RenderingLevel = 0 | 1 | 2 | 3;

export interface SubmitMetadataOffer {
  chainId: number;
  address: string;
  selector: string;
  /** Pre-filled ERC-7730 v2 descriptor for the user to complete and submit */
  draft: Record<string, unknown>;
}

export interface ClearSignView {
  verdict: Verdict;
  reason: string;
  intent: string;
  /** Same multi-line text the `kaisign clear-sign` CLI prints */
  text: string;
  warnings: string[];
  level: RenderingLevel;
  /** Human-readable rendering source(s), e.g. "Ethereum Foundation ERC-7730 registry" */
  sources: string[];
  /** Level 3 only */
  selectorDecode?: SelectorDecode | null;
  aiPrompt?: string;
  ai?: AiExplanation;
  aiStatus?: 'pending' | 'done' | 'unavailable' | 'failed';
  submit?: SubmitMetadataOffer;
}

const SOURCE_LABEL: Partial<Record<ContractSummary['attestation'], string>> = {
  'ef-registry': 'Ethereum Foundation ERC-7730 registry',
  sourcify: 'Sourcify-verified ABI',
  'leaf-verified': 'KaiSign registry (on-chain attested)',
  'local-metadata': 'KaiSign metadata (attestation pending)'
};

export const LEVEL_LABEL: Record<RenderingLevel, string> = {
  0: 'No calldata',
  1: 'Level 1 · Public registry',
  2: 'Level 2 · KaiSign registry',
  3: 'Level 3 · AI translation (unverified)'
};

function nativeSymbol(chainId: number): string {
  return chainId === 100 ? 'xDAI' : chainId === 137 ? 'POL' : 'ETH';
}

function levelFor(contracts: ContractSummary[], decoded: boolean): RenderingLevel {
  if (!decoded || contracts.some(c => !c.decoded)) return 3;
  // A transaction is only as strong as its weakest renderer.
  return contracts.some(c => c.attestation === 'ef-registry' || c.attestation === 'sourcify') ? 1 : 2;
}

/** ERC-7730 v2 skeleton from the matched signature, for the submit-metadata flow. */
export function draftDescriptor(chainId: number, address: string, decode: SelectorDecode | null | undefined, selector: string): Record<string, unknown> {
  const name = decode?.signature.slice(0, decode.signature.indexOf('(')) ?? `function_${selector.slice(2)}`;
  const args = decode?.args ?? [];
  const key = `${name}(${args.map((a, i) => `${a.type} arg${i}`).join(', ')})`;
  return {
    $schema: 'https://github.com/ethereum/clear-signing-erc7730-registry/blob/master/specs/erc7730-v2.schema.json',
    context: { $id: 'TODO contract name', contract: { deployments: [{ chainId, address }] } },
    metadata: { owner: 'TODO project name', contractName: 'TODO' },
    display: {
      formats: {
        [decode ? key : selector]: {
          intent: 'TODO what this does, e.g. "Swap tokens"',
          fields: args.map((a, i) => ({
            path: `#.arg${i}`,
            label: `TODO label for arg${i} (${a.type})`,
            format: a.type === 'address' ? 'addressName' : /^uint/.test(a.type) ? 'raw' : 'raw',
            visible: 'always'
          }))
        }
      }
    }
  };
}

function levelThree(tx: TranslationInput, base: Pick<ClearSignView, 'verdict' | 'reason' | 'text' | 'warnings'>, decode: SelectorDecode | null): ClearSignView {
  const selector = tx.data.slice(0, 10).toLowerCase();
  const fn = decode ? decode.signature : `unknown function ${selector}`;
  return {
    ...base,
    level: 3,
    sources: decode ? [`Sourcify signature database${decode.verifiedContract ? ' (verified contract)' : ' (unverified signature)'}`] : [],
    intent: decode ? `Calls ${fn} — not clear-signed` : `Unknown call to ${tx.to} — not clear-signed`,
    text: `${base.text.trimEnd()}\nLevel 3: ${decode ? `selector matched ${fn}${decode.verifiedContract ? '' : ' (signature never seen in a verified contract)'}` : 'no known signature for this selector'}\n`
      + (decode ? decode.args.map((a, i) => `  arg${i} ${a.type} = ${a.value}`).join('\n') + '\n' : ''),
    selectorDecode: decode,
    aiPrompt: buildTranslationPrompt(tx, decode),
    aiStatus: aiExplainer.available ? 'pending' : 'unavailable',
    submit: { chainId: tx.chainId, address: tx.to.toLowerCase(), selector, draft: draftDescriptor(tx.chainId, tx.to.toLowerCase(), decode, selector) }
  };
}

export interface RenderInput {
  chainId: number;
  to: string | null;
  data: string;
  value: bigint | string;
  from?: string;
}

export async function renderTransaction(input: RenderInput, deps: { selectorLookup?: typeof decodeBySelector } = {}): Promise<ClearSignView> {
  const value = BigInt(input.value || 0);
  const shown = `${formatEther(value)} ${nativeSymbol(input.chainId)}`;

  if (!input.to) {
    const bytes = (input.data.length - 2) / 2;
    const intent = `Deploy a contract (${bytes} bytes of init code)${value > 0n ? `, sending ${shown}` : ''}`;
    return {
      verdict: 'review', reason: 'contract deployment: init code cannot be clear-signed', intent,
      text: `KaiSign clear-sign\nVerdict:  REVIEW — contract deployment\nIntent: ${intent}\nValue: ${shown}\n`,
      warnings: [], level: 0, sources: []
    };
  }

  if (!input.data || input.data === '0x') {
    return {
      verdict: 'review', reason: 'plain value transfer: no calldata, confirm the recipient', intent: `Send ${shown} to ${input.to}`,
      text: `KaiSign clear-sign\nVerdict:  REVIEW — plain value transfer\nIntent: Send ${shown} to ${input.to}\n`,
      warnings: [], level: 0, sources: []
    };
  }

  const tx: TranslationInput = { chainId: input.chainId, to: input.to, from: input.from, value: value.toString(), data: input.data };
  const selectorLookup = deps.selectorLookup ?? decodeBySelector;

  try {
    const result = await clearSignTransaction({ to: input.to, data: input.data, chainId: input.chainId, value: value.toString() });
    const verdict: Verdict = result.signing?.verdict ?? (result.safeToSign ? 'safe' : 'review');
    const base = {
      verdict,
      reason: result.signing?.reason ?? (result.safeToSign ? 'fully clear-signed' : 'not fully clear-signed'),
      text: formatPlain(result as unknown as Record<string, unknown>),
      warnings: result.warnings ?? []
    };
    const level = levelFor(result.contracts ?? [], result.decoded);
    if (level === 3) return levelThree(tx, base, await selectorLookup(input.data).catch(() => null));
    const sources = [...new Set((result.contracts ?? []).map(c => SOURCE_LABEL[c.attestation]).filter((s): s is string => Boolean(s)))];
    return { ...base, intent: String(result.aggregatedIntent || result.intent || 'Unknown transaction'), level, sources };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const base = {
      verdict: 'reject' as const,
      reason: `could not clear-sign: ${message}`,
      text: `KaiSign clear-sign\nVerdict:  REJECT — could not clear-sign: ${message}\n`,
      warnings: [message]
    };
    return levelThree(tx, base, await selectorLookup(input.data).catch(() => null));
  }
}

/** Fill in the AI explanation for a Level 3 view (in place). Never changes the verdict. */
export async function explainView(view: ClearSignView, explain = (p: string) => aiExplainer.explain(p)): Promise<ClearSignView> {
  if (view.level !== 3 || !view.aiPrompt || view.aiStatus !== 'pending') return view;
  try {
    const ai = await explain(view.aiPrompt);
    if (ai) { view.ai = ai; view.aiStatus = 'done'; } else view.aiStatus = 'failed';
  } catch (error) {
    view.aiStatus = 'failed';
    console.error('[ai-explainer]', error instanceof Error ? error.message : String(error));
  }
  return view;
}
