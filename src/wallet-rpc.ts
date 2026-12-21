#!/usr/bin/env node
/**
 * KaiSign Wallet RPC — a clear-signing approval gateway in front of the Nethermind
 * light client (NethermindEth/nethermind PR #14457).
 *
 *   wallet (MetaMask, Rabby, Frame, ethers, viem …)
 *        │  RPC URL http://127.0.0.1:8546
 *        ▼
 *   KaiSign Wallet RPC ── eth_sendRawTransaction is held, clear-signed and shown
 *        │                 for one-click approval (browser, terminal, or auto for SAFE)
 *        ▼
 *   Nethermind light client http://127.0.0.1:8545 (verified reads, P2P relay)
 *
 * Every other request is forwarded unchanged, except that block tags the light
 * client refuses (`pending`, `safe`) are mapped to the closest verified tag so
 * ordinary wallets work without a custom nonce manager.
 */

import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import QRCode from 'qrcode';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { Transaction, formatEther, formatUnits } from 'ethers';
import { renderTransaction, explainView, type ClearSignView } from './services/rendering-levels.js';
import { publicSourcesEnabled } from './services/ef-registry.js';
import { aiExplainer } from './services/ai-explainer.js';
import { RPC_URLS } from './config/constants.js';
import { lightClients, parseLightClientConfig } from './services/light-client.js';
import { ActivationManager, feeConfigFromEnv } from './services/activation.js';
import { PushNotifier, SERVICE_WORKER_JS, loadOrCreateVapidKeys } from './services/push.js';
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// ─── Types ──────────────────────────────────────────────────────────────────

export type { Verdict, ClearSignView, RenderingLevel } from './services/rendering-levels.js';

export interface TxSummary {
  hash: string;
  from: string;
  to: string | null;
  value: string;
  nonce: number;
  chainId: number;
  gasLimit: string;
  maxFeePerGas?: string;
  dataBytes: number;
}

export type ApprovalStatus = 'waiting' | 'approved' | 'rejected' | 'broadcast' | 'failed';

export interface Approval {
  id: string;
  createdAt: number;
  /** When a waiting approval auto-rejects (ms since epoch); extendable from the page */
  expiresAt?: number;
  status: ApprovalStatus;
  decidedBy?: 'browser' | 'terminal' | 'auto' | 'api' | 'timeout' | 'wallet-disconnected';
  result?: string;
  tx: TxSummary;
  clearSign: ClearSignView;
}

export interface WalletRpcOptions {
  /** Upstream JSON-RPC URL: a Nethermind light client or any Ethereum RPC provider */
  upstream: string;
  /** 'light-client' probes /status and its quirks; 'rpc' is any ordinary provider (default) */
  upstreamKind?: 'light-client' | 'rpc';
  host?: string;
  port?: number;
  /** 'safe' broadcasts SAFE (fully decoded + registry-attested) transactions without a click */
  autoApprove?: 'none' | 'safe';
  approvalTimeoutMs?: number;
  /** Map `pending`→`latest` and `safe`→`finalized` (the light client rejects both) */
  rewriteBlockTags?: boolean;
  clearSign?: (tx: Transaction, chainId: number) => Promise<ClearSignView>;
  /** Level 3: fill in the AI explanation (in place) after the approval is shown */
  explain?: (view: ClearSignView) => Promise<ClearSignView>;
  log?: (message: string) => void;
  /** Called when a transaction needs a human decision */
  onPending?: (approval: Approval) => void;
  token?: string;
  /**
   * Remote mode (VPS / tailnet): secrets in the URL path replace the loopback-only rule.
   * Wallet URL: /rpc/<rpcToken>; owner approval page: /a/<approvalKey>/.
   * A leaked wallet URL can read and queue transactions but never approve them.
   */
  remote?: { rpcToken: string; approvalKey: string };
  /** Optional on-chain activation fee; RPC stays closed until it is paid */
  activation?: ActivationManager;
  /** Web Push to the owner's phone when a transaction waits */
  push?: PushNotifier;
  /** Persist owner settings (approval timeout) across restarts */
  settingsFile?: string;
  /** Most transactions that may wait for approval at once (shared endpoint: per channel) */
  maxPending?: number;
  /** Shown as a banner on the approval page (e.g. a beta / shared-endpoint notice) */
  notice?: string;
}

/** How a request reached a gateway: its own server, or a shared hub that mounts many. */
export interface MountContext {
  /** Owner secret the approval page must send back in X-KaiSign-Token */
  ownerKey: string;
  /** Path prefix of the approval page ('' locally, '/a/<key>' remotely) */
  base: string;
  /** Wallet RPC path shown on the approval page */
  rpcPath: string;
  origin?: string;
  /** The Origin header is this site itself (the approval page) */
  selfOrigin: boolean;
}

export type RouteTarget = { kind: 'rpc' } | { kind: 'ui'; sub: string };

/** JSON-RPC error when a channel already has too many approvals waiting. */
export const TOO_MANY_PENDING = -32005;

/** Approval timeout bounds (seconds). The default leaves time to unlock the phone and read. */
export const DEFAULT_APPROVAL_TIMEOUT_SECONDS = 180;
export const MIN_APPROVAL_TIMEOUT_SECONDS = 30;
export const MAX_APPROVAL_TIMEOUT_SECONDS = 1800;
const EXTEND_SECONDS = 60;

export function clampTimeoutSeconds(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_APPROVAL_TIMEOUT_SECONDS;
  return Math.min(MAX_APPROVAL_TIMEOUT_SECONDS, Math.max(MIN_APPROVAL_TIMEOUT_SECONDS, Math.round(value)));
}

const ASSETS_DIR = fileURLToPath(new URL('../assets/', import.meta.url));

/** Minimum secret length for remote mode: 128 bits as hex. */
export const MIN_SECRET_LENGTH = 32;

function secretEquals(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Methods a wallet needs to add the network before the node is activated. */
const PRE_ACTIVATION_METHODS = new Set(['eth_chainId', 'net_version', 'web3_clientVersion']);
export const NOT_ACTIVATED = -32002;

type JsonRpcId = string | number | null;
interface JsonRpcRequest { jsonrpc?: string; id?: JsonRpcId; method?: unknown; params?: unknown }
interface JsonRpcResponse { jsonrpc: '2.0'; id: JsonRpcId; result?: unknown; error?: { code: number; message: string; data?: unknown } }

// ─── Constants ──────────────────────────────────────────────────────────────

const MAX_BODY_BYTES = 5 * 1024 * 1024; // light client allows 4 MiB + 64 KiB for raw tx / call bodies
const UPSTREAM_TIMEOUT_MS = 95_000;     // light client deadline is 90 s per request
const HISTORY_LIMIT = 25;
/** A relayed tx that never lands must not leave wallets on a nonce gap forever. */
const LOCAL_NONCE_TTL_MS = 15 * 60_000;

/** EIP-1193 "user rejected the request" — wallets show this as a normal cancel. */
export const USER_REJECTED = 4001;

const BLOCK_PARAM_INDEX: Record<string, number> = {
  eth_getBalance: 1,
  eth_getCode: 1,
  eth_getTransactionCount: 1,
  eth_getStorageAt: 2,
  eth_call: 1,
  eth_estimateGas: 1,
  eth_getProof: 2,
  eth_feeHistory: 1,
  eth_getBlockByNumber: 0,
  eth_getBlockTransactionCountByNumber: 0,
  eth_getTransactionByBlockNumberAndIndex: 0,
  eth_getBlockReceipts: 0
};

const TAG_REWRITE: Record<string, string> = { pending: 'latest', safe: 'finalized' };

function nativeSymbol(chainId: number): string {
  return chainId === 100 ? 'xDAI' : 'ETH';
}

// ─── Clear signing ──────────────────────────────────────────────────────────

export async function defaultClearSign(tx: Transaction, chainId: number): Promise<ClearSignView> {
  return renderTransaction({ chainId, to: tx.to, data: tx.data, value: tx.value, from: tx.from ?? undefined });
}

export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname.length > 1 || u.search ? '/…' : ''}`;
  } catch {
    return '(invalid URL)';
  }
}

export function summarizeTransaction(tx: Transaction): TxSummary {
  return {
    hash: tx.hash ?? '',
    from: tx.from ?? '',
    to: tx.to,
    value: tx.value.toString(),
    nonce: tx.nonce,
    chainId: Number(tx.chainId),
    gasLimit: tx.gasLimit.toString(),
    maxFeePerGas: (tx.maxFeePerGas ?? tx.gasPrice)?.toString(),
    dataBytes: (tx.data.length - 2) / 2
  };
}

// ─── Request helpers ────────────────────────────────────────────────────────

function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  let hostname: string;
  try {
    hostname = new URL(`http://${hostHeader}`).hostname;
  } catch {
    return false;
  }
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1';
}

function isExtensionOrigin(origin: string): boolean {
  return /^(chrome-extension|moz-extension|safari-web-extension|ms-browser-extension):\/\//.test(origin);
}

function isSelfOrigin(origin: string, hostHeader: string | undefined, remote = false): boolean {
  if (!hostHeader) return false;
  try {
    const o = new URL(origin);
    if (remote) return (o.protocol === 'https:' || o.protocol === 'http:') && o.host === hostHeader;
    return o.protocol === 'http:' && o.host === hostHeader && isLoopbackHost(o.host);
  } catch {
    return false;
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function rpcError(id: JsonRpcId | undefined, code: number, message: string, data?: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id: id ?? null, error: data === undefined ? { code, message } : { code, message, data } };
}

function rewriteTag(value: unknown): unknown {
  return typeof value === 'string' && TAG_REWRITE[value] ? TAG_REWRITE[value] : value;
}

/** Map block tags the light client refuses onto the nearest verified tag. */
export function rewriteBlockTags(method: string, params: unknown): unknown {
  if (!Array.isArray(params)) return params;
  const out = [...params];
  if (method === 'eth_getLogs' && out[0] && typeof out[0] === 'object') {
    const filter = { ...(out[0] as Record<string, unknown>) };
    if ('fromBlock' in filter) filter.fromBlock = rewriteTag(filter.fromBlock);
    if ('toBlock' in filter) filter.toBlock = rewriteTag(filter.toBlock);
    out[0] = filter;
    return out;
  }
  const index = BLOCK_PARAM_INDEX[method];
  if (index !== undefined && index < out.length) out[index] = rewriteTag(out[index]);
  return out;
}

// ─── Gateway ────────────────────────────────────────────────────────────────

interface Waiter {
  resolve: (decision: { approve: boolean; by: NonNullable<Approval['decidedBy']>; reason?: string }) => void;
}

export class WalletRpcGateway {
  readonly token: string;
  readonly server: Server;
  private readonly options: Required<Omit<WalletRpcOptions, 'onPending' | 'token' | 'host' | 'port' | 'remote' | 'activation' | 'push' | 'settingsFile' | 'approvalTimeoutMs' | 'notice'>>
    & Pick<WalletRpcOptions, 'onPending' | 'remote' | 'activation' | 'push' | 'settingsFile' | 'notice'>;
  /** Live approval timeout; changeable from the owner page */
  private approvalTimeoutMs: number;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly approvals = new Map<string, Approval>();
  private readonly waiters = new Map<string, Waiter>();
  /** sender → next nonce after the highest transaction this gateway relayed */
  private readonly localNonces = new Map<string, { next: number; at: number }>();
  private nextId = 1;
  private chainIdPromise?: Promise<number>;

  constructor(options: WalletRpcOptions) {
    if (options.remote) {
      for (const [name, value] of Object.entries(options.remote)) {
        if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length < MIN_SECRET_LENGTH) {
          throw new Error(`remote ${name} must be at least ${MIN_SECRET_LENGTH} URL-safe characters`);
        }
      }
      if (options.remote.rpcToken === options.remote.approvalKey) throw new Error('rpcToken and approvalKey must differ');
    }
    this.token = options.remote?.approvalKey ?? options.token ?? randomBytes(24).toString('hex');
    this.options = {
      remote: options.remote,
      activation: options.activation,
      push: options.push,
      settingsFile: options.settingsFile,
      maxPending: options.maxPending ?? Number.POSITIVE_INFINITY,
      notice: options.notice,
      upstream: options.upstream,
      upstreamKind: options.upstreamKind ?? 'rpc',
      autoApprove: options.autoApprove ?? 'none',
      rewriteBlockTags: options.rewriteBlockTags ?? true,
      clearSign: options.clearSign ?? defaultClearSign,
      explain: options.explain ?? (view => explainView(view)),
      log: options.log ?? ((message: string) => console.error(message)),
      onPending: options.onPending
    };
    this.approvalTimeoutMs = options.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_SECONDS * 1000;
    this.loadSettings();
    this.server = createServer((req, res) => {
      this.handle(req, res).catch(error => {
        this.options.log(`[wallet-rpc] request failed: ${error instanceof Error ? error.message : String(error)}`);
        if (!res.headersSent) this.sendJson(req, res, 500, rpcError(null, -32603, 'internal error'));
        else res.end();
      });
    });
  }

  listen(port: number, host = '127.0.0.1'): Promise<{ port: number; host: string }> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => {
        const address = this.server.address();
        resolve({ port: typeof address === 'object' && address ? address.port : port, host });
      });
    });
  }

  close(): Promise<void> {
    for (const id of [...this.waiters.keys()]) this.decide(id, false, 'api', 'gateway shutting down');
    return new Promise(resolve => this.server.close(() => resolve()));
  }

  list(): { pending: Approval[]; recent: Approval[] } {
    const all = [...this.approvals.values()];
    return {
      pending: all.filter(a => a.status === 'waiting'),
      recent: all.filter(a => a.status !== 'waiting').sort((a, b) => b.createdAt - a.createdAt).slice(0, HISTORY_LIMIT)
    };
  }

  /** Resolve a waiting approval. Returns false when it is unknown or already decided. */
  decide(id: string, approve: boolean, by: NonNullable<Approval['decidedBy']>, reason?: string): boolean {
    const waiter = this.waiters.get(id);
    if (!waiter) return false;
    this.waiters.delete(id);
    const timer = this.timers.get(id);
    if (timer) clearTimeout(timer);
    this.timers.delete(id);
    // Remove the phone notification once it is decided anywhere.
    void this.options.push?.notify({ type: 'close', tag: `kaisign-${id}` }).catch(() => {});
    waiter.resolve({ approve, by, reason });
    return true;
  }

  get approvalTimeoutSeconds(): number {
    return Math.round(this.approvalTimeoutMs / 1000);
  }

  /** Change the timeout for new approvals; persisted when a settings file is configured. */
  setApprovalTimeout(seconds: number): number {
    const clamped = clampTimeoutSeconds(seconds);
    this.approvalTimeoutMs = clamped * 1000;
    if (this.options.settingsFile) {
      mkdirSync(dirname(this.options.settingsFile), { recursive: true });
      writeFileSync(this.options.settingsFile, JSON.stringify({ approvalTimeoutSeconds: clamped }, null, 2), { mode: 0o600 });
    }
    return clamped;
  }

  private loadSettings(): void {
    const file = this.options.settingsFile;
    if (!file || !existsSync(file)) return;
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8')) as { approvalTimeoutSeconds?: number };
      if (saved.approvalTimeoutSeconds) this.approvalTimeoutMs = clampTimeoutSeconds(saved.approvalTimeoutSeconds) * 1000;
    } catch { /* keep the configured default */ }
  }

  private schedule(approval: Approval): void {
    const existing = this.timers.get(approval.id);
    if (existing) clearTimeout(existing);
    const delay = Math.max(0, (approval.expiresAt ?? Date.now()) - Date.now());
    this.timers.set(approval.id, setTimeout(() => this.decide(approval.id, false, 'timeout', 'approval timed out'), delay));
  }

  /** Give a waiting approval more time (bounded by the maximum timeout from its creation). */
  extend(id: string, seconds = EXTEND_SECONDS): number | undefined {
    const approval = this.approvals.get(id);
    if (!approval || approval.status !== 'waiting' || !this.waiters.has(id)) return undefined;
    const cap = approval.createdAt + MAX_APPROVAL_TIMEOUT_SECONDS * 1000;
    approval.expiresAt = Math.min(cap, Math.max(approval.expiresAt ?? Date.now(), Date.now()) + seconds * 1000);
    this.schedule(approval);
    return approval.expiresAt;
  }

  /** Oldest waiting approval, for single-key terminal decisions. */
  oldestPending(): Approval | undefined {
    return this.list().pending.sort((a, b) => a.createdAt - b.createdAt)[0];
  }

  // ── upstream ──

  private async upstream(body: unknown): Promise<JsonRpcResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    try {
      const response = await fetch(this.options.upstream, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      const text = await response.text();
      try {
        return JSON.parse(text) as JsonRpcResponse;
      } catch {
        return rpcError((body as JsonRpcRequest).id, -32603, `light client returned HTTP ${response.status}: ${text.slice(0, 200)}`);
      }
    } catch (error) {
      return rpcError((body as JsonRpcRequest).id, -32603, `light client unreachable at ${this.options.upstream}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  private chainId(): Promise<number> {
    if (!this.chainIdPromise) {
      this.chainIdPromise = this.upstream({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }).then(r => {
        if (typeof r.result !== 'string') throw new Error(r.error?.message ?? 'eth_chainId failed');
        return Number(BigInt(r.result));
      });
      this.chainIdPromise.catch(() => { this.chainIdPromise = undefined; });
    }
    return this.chainIdPromise;
  }

  // ── JSON-RPC ──

  private async handleItem(item: unknown, res: ServerResponse): Promise<JsonRpcResponse | undefined> {
    if (!item || typeof item !== 'object' || Array.isArray(item) || typeof (item as JsonRpcRequest).method !== 'string') {
      return rpcError((item as JsonRpcRequest | undefined)?.id, -32600, 'Invalid Request');
    }
    const request = item as JsonRpcRequest & { method: string };
    const isNotification = !('id' in request);

    const activation = this.options.activation;
    if (activation && !activation.active && !PRE_ACTIVATION_METHODS.has(request.method)) {
      return isNotification ? undefined : rpcError(request.id, NOT_ACTIVATED,
        'KaiSign node not activated yet: open your approval page and pay the one-time setup fee');
    }

    if (request.method === 'eth_sendRawTransaction') {
      const response = await this.handleSend(request, res);
      return isNotification ? undefined : response;
    }

    let params = request.params;
    let pendingNonceFor: string | undefined;
    if (this.options.rewriteBlockTags) {
      if (request.method === 'eth_getTransactionCount' && Array.isArray(params) && params[1] === 'pending' && typeof params[0] === 'string') {
        pendingNonceFor = params[0].toLowerCase();
      }
      params = rewriteBlockTags(request.method, params);
    }

    const response = await this.upstream({ ...request, jsonrpc: '2.0', params });
    if (pendingNonceFor && typeof response.result === 'string') {
      const confirmed = Number(BigInt(response.result));
      const local = this.localNonces.get(pendingNonceFor);
      if (local !== undefined) {
        if (local.next <= confirmed || Date.now() - local.at > LOCAL_NONCE_TTL_MS) this.localNonces.delete(pendingNonceFor);
        else response.result = '0x' + local.next.toString(16);
      }
    }
    if (response && !isNotification) response.id = request.id ?? null;
    return isNotification ? undefined : response;
  }

  private async handleSend(request: JsonRpcRequest, res: ServerResponse): Promise<JsonRpcResponse> {
    const raw = Array.isArray(request.params) ? request.params[0] : undefined;
    if (typeof raw !== 'string') return rpcError(request.id, -32602, 'eth_sendRawTransaction expects a hex-encoded signed transaction');

    let tx: Transaction;
    try {
      tx = Transaction.from(raw);
      if (!tx.from) throw new Error('transaction is not signed');
    } catch (error) {
      return rpcError(request.id, -32602, `invalid raw transaction: ${error instanceof Error ? error.message : String(error)}`);
    }

    let chainId: number;
    try {
      chainId = await this.chainId();
    } catch (error) {
      return rpcError(request.id, -32603, `light client not ready: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (tx.chainId !== 0n && Number(tx.chainId) !== chainId) {
      return rpcError(request.id, -32000, `transaction is for chain ${tx.chainId} but this RPC serves chain ${chainId}`);
    }

    if (this.waiters.size >= this.options.maxPending) {
      return rpcError(request.id, TOO_MANY_PENDING, `KaiSign: ${this.waiters.size} transactions are already waiting for approval; decide those first`);
    }

    const approval: Approval = {
      id: String(this.nextId++),
      createdAt: Date.now(),
      status: 'waiting',
      tx: summarizeTransaction(tx),
      clearSign: await this.options.clearSign(tx, chainId)
    };
    this.approvals.set(approval.id, approval);
    this.prune();
    // The AI explanation can take seconds; show the approval now and fill it in when ready.
    if (approval.clearSign.level === 3) void this.options.explain(approval.clearSign).catch(() => undefined);

    const decision = await this.awaitDecision(approval, res);
    approval.decidedBy = decision.by;

    if (!decision.approve) {
      approval.status = 'rejected';
      approval.result = decision.reason ?? 'rejected';
      this.options.log(`[wallet-rpc] #${approval.id} rejected (${decision.by}${decision.reason ? `: ${decision.reason}` : ''})`);
      return rpcError(request.id, USER_REJECTED, `KaiSign: transaction rejected${decision.reason ? ` (${decision.reason})` : ''}`);
    }

    approval.status = 'approved';
    const response = await this.upstream({ jsonrpc: '2.0', id: request.id ?? null, method: 'eth_sendRawTransaction', params: [raw] });
    if (response.error) {
      approval.status = 'failed';
      approval.result = response.error.message;
      this.options.log(`[wallet-rpc] #${approval.id} approved but the light client refused it: ${response.error.message}`);
    } else {
      approval.status = 'broadcast';
      approval.result = String(response.result);
      const sender = tx.from!.toLowerCase();
      this.localNonces.set(sender, { next: Math.max(this.localNonces.get(sender)?.next ?? 0, tx.nonce + 1), at: Date.now() });
      this.options.log(`[wallet-rpc] #${approval.id} approved (${decision.by}) and relayed: ${response.result}`);
    }
    response.id = request.id ?? null;
    return response;
  }

  private awaitDecision(approval: Approval, res: ServerResponse): Promise<{ approve: boolean; by: NonNullable<Approval['decidedBy']>; reason?: string }> {
    if (this.options.autoApprove === 'safe' && approval.clearSign.verdict === 'safe') {
      return Promise.resolve({ approve: true, by: 'auto' });
    }

    return new Promise(resolve => {
      approval.expiresAt = Date.now() + this.approvalTimeoutMs;
      // If the wallet gives up on the request, never broadcast behind its back.
      const onClose = () => {
        if (!res.writableEnded) this.decide(approval.id, false, 'wallet-disconnected', 'wallet closed the request before approval');
      };
      res.once('close', onClose);
      this.waiters.set(approval.id, {
        resolve: decision => {
          res.off('close', onClose);
          resolve(decision);
        }
      });
      this.schedule(approval);
      this.options.onPending?.(approval);
      void this.options.push?.notify({
        type: 'show',
        tag: `kaisign-${approval.id}`,
        title: `${approval.clearSign.verdict.toUpperCase()} · Approve transaction?`,
        body: approval.clearSign.intent
      }, Math.ceil(this.approvalTimeoutMs / 1000)).catch(() => {});
    });
  }

  private prune(): void {
    const decided = [...this.approvals.values()].filter(a => a.status !== 'waiting').sort((a, b) => b.createdAt - a.createdAt);
    for (const old of decided.slice(HISTORY_LIMIT)) this.approvals.delete(old.id);
  }

  // ── HTTP ──

  private corsHeaders(req: IncomingMessage): Record<string, string> {
    const origin = req.headers.origin;
    if (origin && isExtensionOrigin(origin)) {
      return {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        Vary: 'Origin'
      };
    }
    return {};
  }

  private sendJson(req: IncomingMessage, res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...this.corsHeaders(req) });
    res.end(JSON.stringify(body));
  }

  /** Map a request path onto the RPC endpoint or the owner UI, checking path secrets. */
  private route(pathname: string): { kind: 'rpc' } | { kind: 'ui'; sub: string } | undefined {
    const remote = this.options.remote;
    if (!remote) {
      if (pathname === '/' || pathname === '/rpc') return pathname === '/rpc' ? { kind: 'rpc' } : { kind: 'ui', sub: '/' };
      return { kind: 'ui', sub: pathname };
    }
    const [, head, secret, ...rest] = pathname.split('/');
    if (head === 'rpc' && secret && rest.length === 0 && secretEquals(secret, remote.rpcToken)) return { kind: 'rpc' };
    if (head === 'a' && secret && secretEquals(secret, remote.approvalKey)) return { kind: 'ui', sub: '/' + rest.join('/') };
    return undefined;
  }

  private uiBase(): string {
    return this.options.remote ? `/a/${this.options.remote.approvalKey}` : '';
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');

    if (req.method === 'GET' && url.pathname === '/healthz') {
      this.sendJson(req, res, 200, { ok: true });
      return;
    }

    // Local mode follows the light client's exposure rules: loopback Host only (blocks DNS
    // rebinding). Remote mode is reached through a tailnet/VPN name and relies on path secrets.
    if (!this.options.remote && !isLoopbackHost(req.headers.host)) {
      res.writeHead(403).end('non-loopback Host header refused');
      return;
    }
    // Wallet extensions and non-browser callers allowed, ordinary websites refused.
    const origin = req.headers.origin;
    const selfOrigin = origin ? isSelfOrigin(origin, req.headers.host, Boolean(this.options.remote)) : false;
    if (origin && !isExtensionOrigin(origin) && !selfOrigin) {
      res.writeHead(403).end('origin not allowed');
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, this.corsHeaders(req)).end();
      return;
    }

    // A POST to "/" is the classic local wallet URL; remote mode only accepts /rpc/<token>.
    const target = !this.options.remote && req.method === 'POST' && url.pathname === '/' ? { kind: 'rpc' as const } : this.route(url.pathname);
    if (!target) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
      return;
    }

    await this.dispatch(req, res, target, {
      ownerKey: this.token,
      base: this.uiBase(),
      rpcPath: this.options.remote ? `/rpc/${this.options.remote.rpcToken}` : '/',
      origin,
      selfOrigin
    });
  }

  /**
   * Serve a request whose path secret was already checked by the caller (this gateway's own
   * server, or a shared hub that mounts one gateway per private channel).
   */
  async dispatch(req: IncomingMessage, res: ServerResponse, target: RouteTarget, ctx: MountContext): Promise<void> {
    const { origin, selfOrigin } = ctx;
    if (target.kind === 'rpc') {
      if (req.method !== 'POST') {
        res.writeHead(405, { Allow: 'POST', 'Content-Type': 'text/plain' }).end('JSON-RPC needs POST');
        return;
      }
      await this.handleRpc(req, res);
      return;
    }

    const sub = target.sub;
    if (req.method === 'GET' && sub === '/') {
      this.sendPage(res, ctx);
      return;
    }

    // Home Screen app files. Browsers fetch these without the token header; in remote mode
    // the path secret already gates them, and none of them contain private data.
    if (req.method === 'GET' && this.sendAppFile(sub, res, ctx.base)) return;

    // Owner API: the approval page only, never wallet extensions or websites.
    const ownerRequest = (!origin || selfOrigin) && secretEquals(String(req.headers['x-kaisign-token'] ?? ''), ctx.ownerKey);

    if (req.method === 'GET' && sub === '/activation/qr.svg') {
      // <img> requests cannot carry the token header; in remote mode the path secret already
      // authenticated this request, and the QR only encodes the public payment request.
      const status = this.options.activation?.status();
      if (!status?.links || (!this.options.remote && !ownerRequest && origin)) {
        res.writeHead(404).end();
        return;
      }
      const svg = await QRCode.toString(status.links.eip681, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' }).end(svg);
      return;
    }

    if (!ownerRequest) {
      this.sendJson(req, res, 403, { error: 'owner API needs the approval page token' });
      return;
    }

    if (req.method === 'GET' && sub === '/status') {
      await this.sendStatus(req, res, ctx.rpcPath);
      return;
    }
    if (req.method === 'GET' && sub === '/activation') {
      this.sendJson(req, res, 200, this.options.activation?.status() ?? { required: false, active: true });
      return;
    }
    if (req.method === 'GET' && sub === '/approvals') {
      this.sendJson(req, res, 200, this.list());
      return;
    }
    if (sub === '/settings') {
      if (req.method === 'POST') {
        const body = await this.readJson(req);
        const seconds = Number((body as { approvalTimeoutSeconds?: unknown })?.approvalTimeoutSeconds);
        if (!Number.isFinite(seconds)) {
          this.sendJson(req, res, 400, { error: 'approvalTimeoutSeconds must be a number' });
          return;
        }
        this.setApprovalTimeout(seconds);
      }
      this.sendJson(req, res, 200, {
        approvalTimeoutSeconds: this.approvalTimeoutSeconds,
        min: MIN_APPROVAL_TIMEOUT_SECONDS,
        max: MAX_APPROVAL_TIMEOUT_SECONDS
      });
      return;
    }
    if (req.method === 'GET' && sub === '/push/key') {
      this.sendJson(req, res, 200, this.options.push ? { publicKey: this.options.push.publicKey, devices: this.options.push.count } : { publicKey: null });
      return;
    }
    if (req.method === 'POST' && sub === '/push/subscribe' && this.options.push) {
      try {
        this.options.push.subscribe(await this.readJson(req));
        this.sendJson(req, res, 200, { ok: true, devices: this.options.push.count });
      } catch (error) {
        this.sendJson(req, res, 400, { error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }
    if (req.method === 'POST' && sub === '/push/test' && this.options.push) {
      const delivered = await this.options.push.notify({ type: 'show', tag: 'kaisign-test', title: 'KaiSign notifications work', body: 'You will be alerted here when a transaction waits for approval.' }, 60);
      this.sendJson(req, res, 200, { delivered });
      return;
    }
    if (req.method === 'POST' && sub === '/translate') {
      // "Paste a transaction": run all three levels on data the owner pastes, no broadcast.
      const body = await this.readJson(req) as { to?: unknown; data?: unknown; value?: unknown; chainId?: unknown; from?: unknown } | undefined;
      const to = typeof body?.to === 'string' && /^0x[0-9a-fA-F]{40}$/.test(body.to) ? body.to : undefined;
      const data = typeof body?.data === 'string' && /^0x([0-9a-fA-F]{2})*$/.test(body.data.trim()) ? body.data.trim() : undefined;
      let value: bigint;
      try { value = BigInt(typeof body?.value === 'string' || typeof body?.value === 'number' ? body.value : 0); } catch { value = -1n; }
      if (!to || !data || value < 0n) {
        this.sendJson(req, res, 400, { error: 'need to (0x address), data (0x hex) and an optional value in wei' });
        return;
      }
      let chainId = Number(body?.chainId);
      if (!Number.isInteger(chainId) || chainId <= 0) chainId = await this.chainId().catch(() => 1);
      const view = await renderTransaction({ chainId, to, data, value, from: typeof body?.from === 'string' ? body.from : undefined });
      await Promise.race([this.options.explain(view), new Promise(resolve => setTimeout(resolve, 45_000))]);
      this.sendJson(req, res, 200, { chainId, view });
      return;
    }
    const extendMatch = /^\/approvals\/([^/]+)\/extend$/.exec(sub);
    if (req.method === 'POST' && extendMatch) {
      const expiresAt = this.extend(extendMatch[1]);
      this.sendJson(req, res, expiresAt ? 200 : 404, { ok: Boolean(expiresAt), expiresAt });
      return;
    }
    const match = /^\/approvals\/([^/]+)\/(approve|reject)$/.exec(sub);
    if (req.method === 'POST' && match) {
      const ok = this.decide(match[1], match[2] === 'approve', 'browser', match[2] === 'reject' ? 'rejected in browser' : undefined);
      this.sendJson(req, res, ok ? 200 : 404, { ok });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
  }

  private async handleRpc(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readBody(req));
    } catch (error) {
      const tooLarge = error instanceof Error && error.message.includes('too large');
      this.sendJson(req, res, tooLarge ? 413 : 400, rpcError(null, tooLarge ? -32600 : -32700, tooLarge ? 'request body too large' : 'Parse error'));
      return;
    }

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        this.sendJson(req, res, 200, rpcError(null, -32600, 'empty batch'));
        return;
      }
      const responses = (await Promise.all(parsed.map(item => this.handleItem(item, res)))).filter(Boolean);
      if (res.writableEnded || res.destroyed) return;
      if (responses.length === 0) res.writeHead(204, this.corsHeaders(req)).end();
      else this.sendJson(req, res, 200, responses);
      return;
    }

    const response = await this.handleItem(parsed, res);
    if (res.writableEnded || res.destroyed) return;
    if (!response) res.writeHead(204, this.corsHeaders(req)).end();
    else this.sendJson(req, res, 200, response);
  }

  private async sendStatus(req: IncomingMessage, res: ServerResponse, rpcPath: string): Promise<void> {
    let lightClient: unknown = null;
    if (this.options.upstreamKind === 'light-client') {
      try {
        const statusUrl = new URL('/status', this.options.upstream);
        const response = await fetch(statusUrl, { signal: AbortSignal.timeout(5000) });
        lightClient = await response.json();
      } catch (error) {
        lightClient = { error: error instanceof Error ? error.message : String(error) };
      }
    }
    let chainId: number | null = null;
    try { chainId = await this.chainId(); } catch { /* reported via lightClient */ }
    this.sendJson(req, res, 200, {
      gateway: 'kaisign-wallet-rpc',
      // Provider URLs often embed an API key in the path: show the host only.
      upstream: redactUrl(this.options.upstream),
      upstreamKind: this.options.upstreamKind,
      chainId,
      autoApprove: this.options.autoApprove,
      pending: this.list().pending.length,
      walletRpcPath: rpcPath,
      activation: this.options.activation?.status() ?? { required: false, active: true },
      lightClient
    });
  }

  private async readJson(req: IncomingMessage): Promise<unknown> {
    const text = await readBody(req);
    if (text.length > 16_384) throw new Error('body too large');
    return JSON.parse(text || 'null');
  }

  private sendAppFile(sub: string, res: ServerResponse, base: string): boolean {
    if (sub === '/sw.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' }).end(SERVICE_WORKER_JS);
      return true;
    }
    if (sub === '/manifest.webmanifest') {
      res.writeHead(200, { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'no-cache' }).end(JSON.stringify({
        name: 'KaiSign Approvals',
        short_name: 'KaiSign',
        start_url: `${base}/`,
        scope: `${base}/`,
        display: 'standalone',
        background_color: '#16181d',
        theme_color: '#16181d',
        icons: [
          { src: `${base}/icon-192.png`, sizes: '192x192', type: 'image/png' },
          { src: `${base}/icon-512.png`, sizes: '512x512', type: 'image/png' }
        ]
      }));
      return true;
    }
    const icon = /^\/icon-(180|192|512)\.png$/.exec(sub);
    if (icon) {
      try {
        const png = readFileSync(`${ASSETS_DIR}icon-${icon[1]}.png`);
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' }).end(png);
      } catch {
        res.writeHead(404).end();
      }
      return true;
    }
    return false;
  }

  private sendPage(res: ServerResponse, ctx: MountContext): void {
    const nonce = randomBytes(16).toString('base64');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      // The page holds the approval token: never let another site frame or script it.
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src 'self'; worker-src 'self'; manifest-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
      'Referrer-Policy': 'no-referrer'
    });
    res.end(approvalPage(nonce, ctx.ownerKey, ctx.base, this.options.notice));
  }
}

// ─── Approval page ──────────────────────────────────────────────────────────

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function approvalPage(nonce: string, token: string, base: string, notice?: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>KaiSign Approvals</title>
<link rel="manifest" href="${base}/manifest.webmanifest">
<link rel="apple-touch-icon" href="${base}/icon-180.png">
<link rel="icon" type="image/png" href="${base}/icon-192.png">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="KaiSign">
<meta name="apple-mobile-web-app-status-bar-style" content="black">
<meta name="theme-color" content="#16181d">
<style>
  :root { --bg:#f6f7f9; --card:#fff; --text:#16181d; --muted:#5d6470; --line:#e2e5ea;
          --safe:#11845b; --review:#b36b00; --reject:#c62828; --btn:#16181d; --btn-text:#fff; }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#0f1115; --card:#181b21; --text:#eceef2; --muted:#9aa1ad; --line:#2a2f38;
            --safe:#3ccf8e; --review:#f0a83a; --reject:#ff6b6b; --btn:#eceef2; --btn-text:#0f1115; }
  }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--text); font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif; }
  main { max-width:760px; margin:0 auto; padding:24px 16px 64px; }
  h1 { font-size:20px; margin:0 0 4px; }
  .muted { color:var(--muted); font-size:13px; overflow-wrap:anywhere; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:16px; margin-top:16px; }
  .badge { display:inline-block; font-weight:700; font-size:12px; letter-spacing:.04em; padding:2px 8px; border-radius:999px; border:1.5px solid currentColor; }
  .safe { color:var(--safe); } .review { color:var(--review); } .reject { color:var(--reject); }
  .intent { font-size:19px; font-weight:600; margin:10px 0 6px; overflow-wrap:anywhere; }
  dl { display:grid; grid-template-columns:max-content 1fr; gap:2px 12px; margin:10px 0; font-size:13px; }
  dt { color:var(--muted); } dd { margin:0; font-family:ui-monospace,Menlo,monospace; overflow-wrap:anywhere; }
  details pre { white-space:pre-wrap; overflow-wrap:anywhere; font:12px/1.45 ui-monospace,Menlo,monospace; background:var(--bg); padding:10px; border-radius:8px; }
  .actions { display:flex; gap:10px; margin-top:14px; }
  button { flex:1; font:600 16px system-ui,sans-serif; padding:14px; border-radius:10px; cursor:pointer; border:1.5px solid var(--btn); }
  .approve { background:var(--btn); color:var(--btn-text); }
  .approve.risky { background:var(--reject); border-color:var(--reject); color:#fff; }
  .rejectbtn { background:transparent; color:var(--text); }
  .empty { text-align:center; padding:28px 16px; color:var(--muted); }
  .row { display:flex; justify-content:space-between; gap:8px; flex-wrap:wrap; font-size:13px; padding:6px 0; border-top:1px solid var(--line); }
  .row:first-child { border-top:0; }
  code { font-family:ui-monospace,Menlo,monospace; font-size:13px; }
  .warn { color:var(--reject); font-size:13px; margin:4px 0 0; overflow-wrap:anywhere; }
  .pay h2, .wallet h2 { font-size:17px; margin:0 0 6px; }
  .amount { font-size:28px; font-weight:700; margin:6px 0 2px; overflow-wrap:anywhere; }
  .stack { display:flex; flex-direction:column; gap:10px; margin-top:14px; }
  a.btn { display:block; text-align:center; text-decoration:none; font:600 16px system-ui,sans-serif; padding:14px; border-radius:10px; border:1.5px solid var(--btn); color:var(--text); }
  a.btn.primary, button.primary { background:var(--btn); color:var(--btn-text); }
  .qr { display:block; width:200px; max-width:100%; margin:14px auto 4px; background:#fff; padding:8px; border-radius:8px; }
  .copy { display:flex; gap:8px; align-items:center; margin-top:8px; }
  .copy code { flex:1; background:var(--bg); padding:8px; border-radius:8px; overflow-wrap:anywhere; font-size:12px; }
  .copy button { flex:0 0 auto; padding:8px 12px; font-size:14px; }
  .ok { color:var(--safe); font-weight:600; }
  .timer { display:flex; justify-content:space-between; align-items:center; gap:10px; margin-top:12px; font-size:13px; color:var(--muted); }
  .timer button { flex:0 0 auto; padding:6px 12px; font-size:13px; }
  .settings h2 { font-size:17px; margin:0 0 8px; }
  .setting { display:flex; justify-content:space-between; align-items:center; gap:10px; padding:10px 0; border-top:1px solid var(--line); flex-wrap:wrap; }
  .setting:first-of-type { border-top:0; }
  .setting select { font:15px system-ui,sans-serif; padding:8px; border-radius:8px; border:1px solid var(--line); background:var(--bg); color:var(--text); }
  .setting button { flex:0 0 auto; padding:8px 12px; font-size:14px; }
  .level { display:inline-block; font-size:12px; font-weight:600; padding:2px 8px; border-radius:999px; background:var(--bg); border:1px solid var(--line); margin-left:6px; }
  .level.l3 { color:var(--reject); border-color:currentColor; }
  .sources { font-size:13px; color:var(--muted); margin-top:2px; }
  .ai { border:1px dashed var(--line); border-radius:10px; padding:10px 12px; margin-top:10px; font-size:14px; }
  .ai h3, .submit h3 { font-size:14px; margin:0 0 6px; }
  .ai ul { margin:6px 0 0; padding-left:20px; }
  .ai .small, .submit .small { font-size:12px; color:var(--muted); }
  .tools { display:flex; gap:8px; flex-wrap:wrap; margin-top:8px; }
  .tools button, .tools a.btn { flex:0 0 auto; padding:8px 12px; font-size:14px; }
  .submit { margin-top:10px; font-size:14px; }
  .submit ol { margin:6px 0; padding-left:20px; }
  .submit code { overflow-wrap:anywhere; }
  .translate label { display:block; font-size:13px; color:var(--muted); margin-top:8px; }
  .translate input, .translate textarea { width:100%; font:13px ui-monospace,Menlo,monospace; padding:8px; border-radius:8px; border:1px solid var(--line); background:var(--bg); color:var(--text); }
  .translate textarea { min-height:90px; }
  .translate .grid { display:grid; grid-template-columns:1fr 1fr; gap:0 10px; }
  .beta { border:1.5px solid var(--review); color:var(--text); background:var(--card); border-radius:10px; padding:10px 12px; margin:0 0 14px; font-size:13px; overflow-wrap:anywhere; }
  .beta strong { color:var(--review); letter-spacing:.04em; }
</style>
</head>
<body>
<main>
  ${notice ? `<div class="beta" role="note"><strong>BETA</strong> · ${escapeHtml(notice)}</div>` : ''}
  <h1>KaiSign approvals</h1>
  <div class="muted" id="conn">Connecting…</div>
  <div id="activation"></div>
  <div id="pending"></div>
  <div id="wallet"></div>
  <div class="card translate">
    <h2 style="font-size:17px;margin:0 0 4px">Check a transaction</h2>
    <div class="muted">Paste transaction data to see it clear-signed (Level 1 → 2 → 3). Nothing is sent.</div>
    <label for="trTo">To (contract address)</label><input id="trTo" placeholder="0x…" autocomplete="off" spellcheck="false">
    <label for="trData">Data (calldata)</label><textarea id="trData" placeholder="0x…" spellcheck="false"></textarea>
    <div class="grid"><div><label for="trValue">Value (wei)</label><input id="trValue" value="0" inputmode="numeric"></div>
      <div><label for="trChain">Chain ID</label><input id="trChain" placeholder="this node's chain" inputmode="numeric"></div></div>
    <div class="tools"><button id="trGo" class="primary">Translate</button></div>
    <div id="trOut"></div>
  </div>
  <div class="card settings">
    <h2>Settings</h2>
    <div class="setting"><div><div>Phone notifications</div><div class="muted" id="pushState">Checking…</div></div><div><button id="pushBtn" hidden>Enable</button> <button id="pushTest" hidden>Test</button></div></div>
    <div class="setting"><div><div>Approval time limit</div><div class="muted">After this, the wallet is told the transaction was rejected.</div></div>
      <select id="timeout"><option value="60">1 min</option><option value="120">2 min</option><option value="180">3 min</option><option value="300">5 min</option><option value="600">10 min</option><option value="900">15 min</option><option value="1800">30 min</option></select></div>
  </div>
  <div class="card"><strong>Recent</strong><div id="recent" class="muted">None yet.</div></div>
</main>
<script nonce="${nonce}">
const TOKEN = ${JSON.stringify(token)};
const BASE = ${JSON.stringify(base)};
const H = { headers:{ 'X-KaiSign-Token': TOKEN } };
const $ = (tag, cls, text) => { const el = document.createElement(tag); if (cls) el.className = cls; if (text !== undefined) el.textContent = text; return el; };
const sym = id => id === 100 ? 'xDAI' : 'ETH';
const fmtWei = (wei, id) => { try { const v = BigInt(wei); const whole = v / 10n**18n; const frac = (v % 10n**18n).toString().padStart(18,'0').replace(/0+$/,''); return whole + (frac ? '.' + frac : '') + ' ' + sym(id); } catch { return wei; } };
const gwei = wei => { try { return (Number(BigInt(wei)) / 1e9).toFixed(2) + ' gwei'; } catch { return wei; } };
let shown = '';

async function decide(id, action, risky) {
  if (action === 'approve' && risky && !confirm('KaiSign could NOT clear-sign this transaction. Broadcast it anyway?')) return;
  await fetch(BASE + '/approvals/' + encodeURIComponent(id) + '/' + action, { method:'POST', headers:{ 'X-KaiSign-Token': TOKEN } });
  refresh();
}

function card(a) {
  const c = $('div', 'card');
  const v = a.clearSign.verdict;
  c.append($('span', 'badge ' + v, v.toUpperCase()), $('span', 'muted', '  #' + a.id + ' · ' + a.clearSign.reason));
  c.append(levelLine(a.clearSign));
  c.append($('div', 'intent', a.clearSign.intent));
  for (const w of a.clearSign.warnings || []) c.append($('p', 'warn', '⚠ ' + w));
  if (a.clearSign.level === 3) c.append(...levelThree(a.clearSign));
  const dl = $('dl');
  const add = (k, val) => { dl.append($('dt', '', k), $('dd', '', val)); };
  add('From', a.tx.from); add('To', a.tx.to || '(contract creation)'); add('Value', fmtWei(a.tx.value, a.tx.chainId));
  add('Chain', String(a.tx.chainId)); add('Nonce', String(a.tx.nonce)); add('Gas limit', a.tx.gasLimit);
  if (a.tx.maxFeePerGas) add('Max fee', gwei(a.tx.maxFeePerGas));
  add('Tx hash', a.tx.hash);
  c.append(dl);
  const det = $('details'); det.append($('summary', 'muted', 'Full clear-sign report'), $('pre', '', a.clearSign.text)); c.append(det);
  const act = $('div', 'actions');
  const risky = v === 'reject';
  const ok = $('button', 'approve' + (risky ? ' risky' : ''), risky ? 'Approve anyway' : 'Approve & send');
  const no = $('button', 'rejectbtn', 'Reject');
  ok.onclick = () => decide(a.id, 'approve', risky);
  no.onclick = () => decide(a.id, 'reject', false);
  act.append(ok, no); c.append(act);
  const t = $('div', 'timer'); const left = $('span', 'countdown'); left.dataset.expires = a.expiresAt || 0;
  const more = $('button', '', '+1 min'); more.onclick = async () => { await fetch(BASE + '/approvals/' + encodeURIComponent(a.id) + '/extend', { method:'POST', headers:{ 'X-KaiSign-Token': TOKEN } }); shown = ''; refresh(); };
  t.append(left, more); c.append(t);
  return c;
}

const LEVELS = { 0: 'No calldata', 1: 'Level 1 · Public registry', 2: 'Level 2 · KaiSign registry', 3: 'Level 3 · AI translation (unverified)' };

function levelLine(view) {
  const box = $('div');
  box.append($('span', 'level' + (view.level === 3 ? ' l3' : ''), LEVELS[view.level] || ''));
  if (view.sources && view.sources.length) box.append($('div', 'sources', 'Rendered with: ' + view.sources.join(' + ')));
  return box;
}

async function copyText(btn, text) {
  try { await navigator.clipboard.writeText(text); const old = btn.textContent; btn.textContent = 'Copied'; setTimeout(() => btn.textContent = old, 1500); } catch {}
}

function levelThree(view) {
  const out = [];
  const ai = $('div', 'ai');
  ai.append($('h3', '', 'AI translation — advice only, not a verification'));
  if (view.aiStatus === 'done' && view.ai) {
    ai.append($('div', '', view.ai.summary), $('div', 'small', view.ai.action));
    if (view.ai.risks && view.ai.risks.length) { const ul = $('ul'); for (const r of view.ai.risks) ul.append($('li', 'warn', r)); ai.append(ul); }
    ai.append($('div', 'small', 'Confidence: ' + view.ai.confidence + ' · ' + view.ai.model));
  } else if (view.aiStatus === 'pending') {
    ai.append($('div', 'small', 'Asking the AI…'));
  } else {
    ai.append($('div', 'small', view.aiStatus === 'failed' ? 'The AI could not explain this one.' : 'No AI is configured on this node.') ,
      $('div', 'small', 'Copy the prompt and paste it into any AI assistant (Claude, ChatGPT, …). It includes the decoded function from verified selectors.'));
  }
  const tools = $('div', 'tools');
  const copy = $('button', '', 'Copy prompt for any AI'); copy.onclick = () => copyText(copy, view.aiPrompt || '');
  tools.append(copy); ai.append(tools);
  out.push(ai);

  if (view.submit) {
    const s = view.submit;
    const sub = $('details', 'submit');
    sub.append($('summary', '', 'Local metadata draft and registry submission'));
    const storageKey = 'kaisign-draft:' + s.chainId + ':' + s.address.toLowerCase() + ':' + s.selector;
    const edit = document.createElement('textarea');
    edit.rows = 10; edit.style.width = '100%';
    edit.setAttribute('aria-label', 'Local ERC-7730 draft JSON');
    try { edit.value = localStorage.getItem(storageKey) || JSON.stringify(s.draft, null, 2); }
    catch { edit.value = JSON.stringify(s.draft, null, 2); }
    const saved = $('div', 'small', 'Unverified draft. Saving does not change this approval or submit anything on-chain.');
    const save = $('button', '', 'Save draft on this device');
    const checkedDraft = () => {
      const draft = JSON.parse(edit.value);
      const deployments = draft?.context?.contract?.deployments;
      if (!Array.isArray(deployments) || deployments.length !== 1 || deployments[0]?.chainId !== s.chainId || String(deployments[0]?.address).toLowerCase() !== s.address.toLowerCase() || 'includes' in draft) {
        throw new Error('Use a standalone descriptor bound only to this chain and contract.');
      }
      return JSON.stringify(draft, null, 2);
    };
    save.onclick = () => {
      try { localStorage.setItem(storageKey, checkedDraft()); saved.textContent = 'Saved locally. Not verified or submitted.'; }
      catch (err) { saved.textContent = String(err.message || err); }
    };
    sub.append(edit, save, saved);
    const blob = new Blob([JSON.stringify(s.draft, null, 2) + '\\n'], { type: 'application/json' });
    const dl = $('a', 'btn', 'Download draft metadata (ERC-7730)'); dl.href = URL.createObjectURL(blob); dl.download = 'calldata-' + s.address.slice(2, 10) + '.json';
    dl.onclick = (event) => {
      try { const json = checkedDraft(); URL.revokeObjectURL(dl.href); dl.href = URL.createObjectURL(new Blob([json], { type: 'application/json' })); }
      catch (err) { event.preventDefault(); saved.textContent = String(err.message || err); }
    };
    const ol = $('ol');
    ol.append($('li', '', 'Fill in the TODOs in the draft (labels, intent, formats).'));
    const li2 = $('li'); li2.append('In your own KaiSign MCP (runs on your machine, independent of this node), run '); li2.append($('code', '', 'init_submission_scope')); li2.append(' with your smart-account address.'); ol.append(li2);
    const li3 = $('li'); li3.append('Run '); li3.append($('code', '', 'prepare_sponsored_commit')); li3.append(' with the file, send the returned transaction from your smart account, then '); li3.append($('code', '', 'prepare_sponsored_reveal')); li3.append(' once it is mined.'); ol.append(li3);
    ol.append($('li', '', 'Optional: also open a pull request to the Ethereum Foundation ERC-7730 registry so every wallet gets it.'));
    const t = $('div', 'tools'); const cp = $('button', '', 'Copy contract + selector'); cp.onclick = () => copyText(cp, 'chainId ' + s.chainId + ' · ' + s.address + ' · ' + s.selector);
    t.append(dl, cp);
    sub.append($('div', 'small', 'Contract ' + s.address + ' · chain ' + s.chainId + ' · selector ' + s.selector), ol, t);
    out.push(sub);
  }
  return out;
}

document.getElementById('trGo').onclick = async () => {
  const out = document.getElementById('trOut'); const btn = document.getElementById('trGo');
  const body = { to: document.getElementById('trTo').value.trim(), data: document.getElementById('trData').value.replace(/\\s+/g, ''), value: document.getElementById('trValue').value.trim() || '0' };
  const chain = document.getElementById('trChain').value.trim(); if (chain) body.chainId = Number(chain);
  btn.disabled = true; btn.textContent = 'Translating…'; out.replaceChildren();
  try {
    const r = await fetch(BASE + '/translate', { method:'POST', headers:{ 'X-KaiSign-Token': TOKEN, 'Content-Type':'application/json' }, body: JSON.stringify(body) });
    const res = await r.json();
    if (!r.ok) { out.append($('p', 'warn', res.error || 'Could not translate')); return; }
    const v = res.view; const c = $('div');
    c.append($('span', 'badge ' + v.verdict, v.verdict.toUpperCase()), $('span', 'muted', '  ' + v.reason), levelLine(v), $('div', 'intent', v.intent));
    for (const w of v.warnings || []) c.append($('p', 'warn', '⚠ ' + w));
    if (v.level === 3) c.append(...levelThree(v));
    const det = $('details'); det.append($('summary', 'muted', 'Full clear-sign report'), $('pre', '', v.text)); c.append(det);
    out.append(c);
  } catch (e) { out.append($('p', 'warn', String(e))); }
  finally { btn.disabled = false; btn.textContent = 'Translate'; }
};

function copyRow(text) {
  const row = $('div', 'copy'); const code = $('code', '', text); const b = $('button', '', 'Copy');
  b.onclick = async () => { try { await navigator.clipboard.writeText(text); b.textContent = 'Copied'; setTimeout(() => b.textContent = 'Copy', 1500); } catch {} };
  row.append(code, b); return row;
}

/** ERC-20 transfer(recipient, amount) calldata */
function transferData(to, units) {
  return '0xa9059cbb' + to.slice(2).toLowerCase().padStart(64, '0') + BigInt(units).toString(16).padStart(64, '0');
}

async function payInBrowser(a, btn) {
  try {
    btn.textContent = 'Check your wallet…';
    const [from] = await window.ethereum.request({ method:'eth_requestAccounts' });
    try { await window.ethereum.request({ method:'wallet_switchEthereumChain', params:[{ chainId:'0x' + a.chainId.toString(16) }] }); } catch {}
    await window.ethereum.request({ method:'eth_sendTransaction', params:[{ from, to:a.token, data:transferData(a.recipient, a.amountUnits) }] });
    btn.textContent = 'Sent — waiting for confirmation…';
  } catch (e) { btn.textContent = 'Pay with this browser wallet'; alert(e.message || e); }
}

let activationKey = '';
function renderActivation(a) {
  const box = document.getElementById('activation');
  const key = JSON.stringify([a.required, a.active, a.amountUnits, a.error && !a.amountUnits]);
  if (!a.required || (a.active && activationKey === key)) { if (!a.required) box.replaceChildren(); return; }
  if (activationKey === key) { const s = document.getElementById('scan'); if (s && a.scannedTo) s.textContent = 'Watching the chain for your payment… (block ' + a.scannedTo + ')'; return; }
  activationKey = key;
  const c = $('div', 'card pay');
  if (a.active) {
    c.append($('h2', 'ok', '✓ Node activated'), $('div', 'muted', 'Payment ' + a.activated.txHash.slice(0, 10) + '…' + a.activated.txHash.slice(-8) + ' verified by your own light client.'));
    box.replaceChildren(c); return;
  }
  c.append($('h2', '', 'Activate your KaiSign node'));
  if (!a.amountUnits) { c.append($('div', 'muted', 'Preparing payment request: ' + (a.error || 'waiting for the light client to sync…'))); box.replaceChildren(c); return; }
  c.append($('div', 'muted', 'One-time setup fee, paid on ' + a.chainName + '. Send exactly:'));
  c.append($('div', 'amount', a.amount + ' ' + a.symbol));
  c.append($('div', 'muted', 'The last digits identify this node. Your node verifies the payment itself — no payment processor, no account.'));
  const st = $('div', 'stack');
  if (window.ethereum) {
    const b = $('button', 'primary', 'Pay with this browser wallet'); b.onclick = () => payInBrowser(a, b); st.append(b);
  }
  const mm = $('a', 'btn' + (window.ethereum ? '' : ' primary'), 'Pay in MetaMask app'); mm.href = a.links.metamask; st.append(mm);
  const any = $('a', 'btn', 'Pay with another wallet app'); any.href = a.links.eip681; st.append(any);
  c.append(st);
  const qr = $('img', 'qr'); qr.src = BASE + '/activation/qr.svg'; qr.alt = 'Payment QR code'; c.append(qr);
  c.append($('div', 'muted', 'Or scan with a wallet on another phone.'));
  const det = $('details'); det.append($('summary', 'muted', 'Pay manually'));
  det.append($('div', 'muted', 'Token (' + a.symbol + ') contract'), copyRow(a.token), $('div', 'muted', 'Send to'), copyRow(a.recipient), $('div', 'muted', 'Amount'), copyRow(a.amount));
  c.append(det);
  const scan = $('div', 'muted', 'Watching the chain for your payment…'); scan.id = 'scan'; c.append(scan);
  box.replaceChildren(c);
}

let walletShown = false;
function renderWallet(status) {
  if (walletShown || !status || !status.walletRpcPath || status.walletRpcPath === '/') return;
  walletShown = true;
  const c = $('div', 'card wallet');
  c.append($('h2', '', 'Connect your wallet'));
  c.append($('div', 'muted', status.chainId == null
    ? 'The upstream RPC is not reachable yet. Once it is, edit your wallet network and set its RPC URL to:'
    : 'In your wallet, edit the network with chain ID ' + status.chainId + ' and set its RPC URL to:'));
  c.append(copyRow(location.origin + status.walletRpcPath));
  c.append($('div', 'muted', 'Keep this URL private. It can queue transactions, but only this page can approve them.'));
  document.getElementById('wallet').replaceChildren(c);
}

async function refresh() {
  try {
    const [list, status] = await Promise.all([
      fetch(BASE + '/approvals', H).then(r => r.json()),
      fetch(BASE + '/status', H).then(r => r.json()).catch(() => null)
    ]);
    if (status && status.activation) renderActivation(status.activation);
    if (status && (!status.activation || status.activation.active)) renderWallet(status);
    if (status) {
      const lc = status.lightClient || {};
      const fresh = lc.latest && typeof lc.latest.fresh === 'boolean' ? (lc.latest.fresh ? 'fresh head' : 'STALE head') : (lc.startupStage || lc.error || 'unknown');
      const up = status.upstreamKind === 'light-client' ? 'light client: ' + fresh : 'upstream RPC: ' + status.upstream;
      document.getElementById('conn').textContent = 'Node: ' + location.host + ' · ' + (status.chainId == null ? 'upstream not reachable yet' : 'chain ' + status.chainId) + ' · ' + up + ' · auto-approve: ' + status.autoApprove;
    }
    const key = JSON.stringify(list.pending.map(a => [a.id, a.expiresAt, a.clearSign.aiStatus]));
    if (key !== shown) {
      shown = key;
      const box = document.getElementById('pending');
      box.replaceChildren(...(list.pending.length ? list.pending.map(card) : [Object.assign($('div', 'card empty', 'No transactions waiting. Send one from your wallet.'))]));
    }
    document.title = (list.pending.length ? '(' + list.pending.length + ') ' : '') + 'KaiSign Approvals';
    const recent = document.getElementById('recent');
    if (list.recent.length) recent.replaceChildren(...list.recent.map(a => {
      const r = $('div', 'row');
      r.append($('span', '', '#' + a.id + ' ' + a.clearSign.intent), $('span', '', a.status + (a.decidedBy ? ' · ' + a.decidedBy : '') + (a.result ? ' · ' + a.result : '')));
      return r;
    }));
  } catch (e) {
    document.getElementById('conn').textContent = 'Gateway unreachable: ' + e.message;
  }
}
function tick() {
  for (const el of document.querySelectorAll('.countdown')) {
    const ms = Number(el.dataset.expires) - Date.now();
    if (!ms) { el.textContent = ''; continue; }
    const s = Math.max(0, Math.round(ms / 1000));
    el.textContent = 'Auto-rejects in ' + Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  }
}

// ── Notifications (Web Push from your own node) ──
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
function b64ToBytes(b64) { const p = '='.repeat((4 - b64.length % 4) % 4); const raw = atob((b64 + p).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(raw, c => c.charCodeAt(0)); }
async function pushStatus() {
  const state = document.getElementById('pushState'), btn = document.getElementById('pushBtn'), test = document.getElementById('pushTest');
  const key = await fetch(BASE + '/push/key', H).then(r => r.json()).catch(() => ({}));
  if (!key.publicKey) { state.textContent = 'Not available on this node.'; return; }
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    state.textContent = isIOS && !standalone ? 'On iPhone: tap Share → Add to Home Screen, then open KaiSign from your Home Screen.' : 'This browser does not support notifications (a secure https:// link is required).';
    return;
  }
  const reg = await navigator.serviceWorker.register(BASE + '/sw.js', { scope: BASE + '/' });
  const sub = await reg.pushManager.getSubscription();
  btn.hidden = false;
  if (sub && Notification.permission === 'granted') { state.textContent = 'On for this device (' + key.devices + ' device' + (key.devices === 1 ? '' : 's') + ').'; btn.textContent = 'Re-enable'; test.hidden = false; }
  else if (Notification.permission === 'denied') { state.textContent = 'Blocked. Allow notifications for KaiSign in Settings.'; btn.hidden = true; }
  else { state.textContent = 'Off — you will only see transactions while this page is open.'; btn.textContent = 'Enable'; }
}
async function enablePush() {
  try {
    if (await Notification.requestPermission() !== 'granted') { pushStatus(); return; }
    const key = await fetch(BASE + '/push/key', H).then(r => r.json());
    const reg = await navigator.serviceWorker.ready;
    const old = await reg.pushManager.getSubscription(); if (old) await old.unsubscribe();
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(key.publicKey) });
    const r = await fetch(BASE + '/push/subscribe', { method:'POST', headers:{ 'X-KaiSign-Token': TOKEN, 'Content-Type':'application/json' }, body: JSON.stringify(sub) });
    if (!r.ok) throw new Error((await r.json()).error);
  } catch (e) { alert('Could not enable notifications: ' + (e.message || e)); }
  pushStatus();
}
document.getElementById('pushBtn').onclick = enablePush;
document.getElementById('pushTest').onclick = () => fetch(BASE + '/push/test', { method:'POST', headers:{ 'X-KaiSign-Token': TOKEN } });

// ── Approval time limit ──
async function loadSettings() {
  const s = await fetch(BASE + '/settings', H).then(r => r.json()).catch(() => null);
  if (!s) return;
  const sel = document.getElementById('timeout');
  if (![...sel.options].some(o => Number(o.value) === s.approvalTimeoutSeconds)) {
    const o = document.createElement('option'); o.value = s.approvalTimeoutSeconds; o.textContent = Math.round(s.approvalTimeoutSeconds / 6) / 10 + ' min'; sel.append(o);
  }
  sel.value = String(s.approvalTimeoutSeconds);
}
document.getElementById('timeout').onchange = e => fetch(BASE + '/settings', { method:'POST', headers:{ 'X-KaiSign-Token': TOKEN, 'Content-Type':'application/json' }, body: JSON.stringify({ approvalTimeoutSeconds: Number(e.target.value) }) }).then(loadSettings);

pushStatus().catch(() => {}); loadSettings();
refresh(); setInterval(refresh, 1000); setInterval(tick, 500);
</script>
</body>
</html>`;
}

// ─── CLI entry ──────────────────────────────────────────────────────────────

function parseFlags(argv: string[]): Record<string, string | boolean> {
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const [key, inline] = arg.slice(2).split('=', 2);
    if (inline !== undefined) flags[key] = inline;
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) flags[key] = argv[++i];
    else flags[key] = true;
  }
  return flags;
}

function usage(): string {
  return [
    'Usage: kaisign-wallet-rpc [--upstream <any Ethereum RPC URL>] [--upstream-kind rpc|light-client]',
    '                          [--port 8546] [--auto-approve none|safe] [--timeout 180] [--no-rewrite-tags] [--open]',
    '',
    'Point your wallet at http://127.0.0.1:8546. Every eth_sendRawTransaction is clear-signed by',
    'KaiSign and held until you approve it in the browser page, or type y / n here.',
    '',
    'Env: KAISIGN_WALLET_RPC_UPSTREAM, KAISIGN_WALLET_RPC_PORT, KAISIGN_WALLET_RPC_HOST,',
    '     KAISIGN_AUTO_APPROVE, KAISIGN_APPROVAL_TIMEOUT_SECONDS, LIGHT_CLIENT_RPC_URL,',
    '     KAISIGN_UPSTREAM_KIND (rpc | light-client; auto-detected from LIGHT_CLIENT_RPC_URL),',
    '     KAISIGN_CHAIN_ID (no upstream set: use that chain\'s built-in public RPC, e.g. 1, 8453, 11155111)',
    '',
    'Rendering levels (docs/RENDERING_LEVELS.md):',
    '  KAISIGN_PUBLIC_SOURCES=off                disable Level 1 (EF registry + Sourcify)',
    '  KAISIGN_EF_REGISTRY_REF                   pin the EF registry to a commit (default master)',
    '  ANTHROPIC_API_KEY                         enable in-app Level 3 AI (else: copy-prompt)',
    '  KAISIGN_AI=off, KAISIGN_AI_MODEL          disable AI / choose model (default claude-opus-5-5)',
    '',
    'Remote mode (VPS / tailnet, see docs/REMOTE_DEPLOY.md):',
    '  KAISIGN_RPC_TOKEN, KAISIGN_APPROVAL_KEY   secrets (>= 32 URL-safe chars) -> /rpc/<token>, /a/<key>/',
    '  KAISIGN_PUBLIC_URL                        e.g. https://kaisign.tail1234.ts.net (for printed links)',
    '  KAISIGN_DATA_DIR                          activation state (default ./.kaisign)',
    '  KAISIGN_FEE_RECIPIENT, KAISIGN_FEE_AMOUNT optional one-time activation fee (USDC by default)',
    '  KAISIGN_PUSH=off                          disable Web Push notifications',
    '  KAISIGN_APPROVAL_TIMEOUT_SECONDS          default 180 (30-1800); also adjustable on the approvals page',
    '',
    'Shared mode (one public URL, a private channel per user, see docs/OASIS_ROFL_BETA.md):',
    '  KAISIGN_SHARED=1 (or --shared)            users create channels on the start page; no accounts',
    '  KAISIGN_BETA_NOTICE                       banner text on every page',
    '  KAISIGN_SHARED_AI=on                      allow in-app AI (off by default: it sees tx data)',
    '  KAISIGN_SHARED_RATE / _BURST              per-channel RPC requests per second / burst (20 / 200)',
    '  KAISIGN_SHARED_MAX_CHANNELS, KAISIGN_SHARED_NEW_PER_MINUTE   capacity limits (5000 / 300)'
  ].join('\n');
}

/**
 * Secrets must be URL-safe because they live in URL paths. Platforms that generate
 * secrets (e.g. Render's generateValue) emit base64 with + / =, so derive a stable
 * URL-safe form from those instead of refusing to start.
 */
export function urlSafeSecret(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  if (/^[A-Za-z0-9_-]+$/.test(trimmed)) return trimmed;
  return createHash('sha256').update(trimmed).digest('base64url');
}

/** Use the configured data dir if writable; otherwise warn loudly and keep running. */
function writableDataDir(dir: string): string {
  try {
    mkdirSync(dir, { recursive: true });
    const probe = join(dir, '.write-test');
    writeFileSync(probe, '');
    rmSync(probe);
    return dir;
  } catch (error) {
    const fallback = join(tmpdir(), 'kaisign');
    mkdirSync(fallback, { recursive: true });
    console.error(`WARNING: ${dir} is not writable (${error instanceof Error ? error.message : String(error)}). Using ${fallback}: settings, phone-notification devices and activation state will NOT survive a restart. Attach a persistent disk at ${dir}.`);
    return fallback;
  }
}

function openBrowser(url: string): void {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    spawn(command, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  } catch { /* best effort */ }
}

async function main(): Promise<void> {
  const flags = parseFlags(process.argv.slice(2));
  if (flags.help || flags.h) {
    console.log(usage());
    return;
  }

  const lightClientUrls = parseLightClientConfig(process.env.LIGHT_CLIENT_RPC_URL).map(entry => entry.url);
  // KAISIGN_CHAIN_ID alone is enough: it picks that chain's built-in public RPC.
  const chainDefault = process.env.KAISIGN_CHAIN_ID ? RPC_URLS[Number(process.env.KAISIGN_CHAIN_ID)]?.[0] : undefined;
  if (process.env.KAISIGN_CHAIN_ID && !chainDefault && !flags.upstream && !process.env.KAISIGN_WALLET_RPC_UPSTREAM?.trim()) {
    console.error(`No built-in RPC for chain ${process.env.KAISIGN_CHAIN_ID}; set KAISIGN_WALLET_RPC_UPSTREAM.`);
    process.exit(1);
  }
  // Blank env values (e.g. an optional field left empty on a hosting dashboard) count as unset.
  const upstream = String(flags.upstream || process.env.KAISIGN_WALLET_RPC_UPSTREAM?.trim() || lightClientUrls[0] || chainDefault || 'http://127.0.0.1:8545');
  // Only a real light client gets light-client treatment (verified-read labels, /status,
  // block-tag rewriting). Any other URL is an ordinary RPC provider.
  const kindSetting = String(flags['upstream-kind'] ?? process.env.KAISIGN_UPSTREAM_KIND ?? '').toLowerCase();
  const upstreamKind: 'light-client' | 'rpc' = kindSetting === 'light-client' || kindSetting === 'rpc'
    ? kindSetting
    : lightClientUrls.includes(upstream) ? 'light-client' : 'rpc';
  const port = Number(flags.port ?? process.env.KAISIGN_WALLET_RPC_PORT ?? process.env.PORT ?? 8546);
  const host = String(flags.host ?? process.env.KAISIGN_WALLET_RPC_HOST ?? '127.0.0.1');
  const autoApprove = String(flags['auto-approve'] ?? process.env.KAISIGN_AUTO_APPROVE ?? 'none') === 'safe' ? 'safe' : 'none';
  const timeoutSeconds = clampTimeoutSeconds(Number(flags.timeout ?? process.env.KAISIGN_APPROVAL_TIMEOUT_SECONDS ?? DEFAULT_APPROVAL_TIMEOUT_SECONDS));

  if (flags.shared || /^(1|true|on|yes)$/i.test(process.env.KAISIGN_SHARED ?? '')) {
    await runShared({ upstream, upstreamKind, port, host, timeoutSeconds });
    return;
  }

  const rpcToken = urlSafeSecret(process.env.KAISIGN_RPC_TOKEN);
  const approvalKey = urlSafeSecret(process.env.KAISIGN_APPROVAL_KEY);
  const remote = rpcToken || approvalKey ? { rpcToken: rpcToken ?? '', approvalKey: approvalKey ?? '' } : undefined;
  if (remote && (!remote.rpcToken || !remote.approvalKey)) {
    console.error('Remote mode needs both KAISIGN_RPC_TOKEN and KAISIGN_APPROVAL_KEY.');
    process.exit(1);
  }

  if (!remote && !isLoopbackHost(host.includes(':') && !host.startsWith('[') ? `[${host}]` : host)) {
    console.error(`Refusing to listen on ${host} without remote-mode secrets (KAISIGN_RPC_TOKEN / KAISIGN_APPROVAL_KEY). Keep it on loopback.`);
    process.exit(1);
  }

  const upstreamRpc = async <T>(method: string, params: unknown[]): Promise<T> => {
    const response = await fetch(upstream, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(95_000)
    });
    const body = await response.json() as { result?: T; error?: { message: string } };
    if (body.error) throw new Error(body.error.message);
    return body.result as T;
  };
  const dataDir = writableDataDir(process.env.KAISIGN_DATA_DIR ?? '.kaisign');
  const fee = feeConfigFromEnv();
  const activation = fee ? new ActivationManager(upstreamRpc, fee, join(dataDir, 'activation.json')) : undefined;
  const push = /^(0|false|off|no)$/i.test(process.env.KAISIGN_PUSH ?? '') ? undefined : new PushNotifier(join(dataDir, 'push.json'));

  // The upstream light client also verifies KaiSign registry reads when it serves Sepolia.
  if (upstreamKind === 'light-client') lightClients.add({ url: upstream });

  // Hosted platforms announce their public HTTPS URL; use it when none is configured.
  const platformUrl = process.env.RENDER_EXTERNAL_URL
    ?? (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : undefined)
    ?? (process.env.FLY_APP_NAME ? `https://${process.env.FLY_APP_NAME}.fly.dev` : undefined);
  const publicBase = (process.env.KAISIGN_PUBLIC_URL || platformUrl || `http://127.0.0.1:${port}`).replace(/\/+$/, '');
  const pageUrl = () => remote ? `${publicBase}/a/${remote.approvalKey}/` : `${publicBase}/`;
  const walletUrl = () => remote ? `${publicBase}/rpc/${remote.rpcToken}` : publicBase;
  const interactive = Boolean(process.stdin.isTTY);

  const gateway = new WalletRpcGateway({
    upstream,
    upstreamKind,
    autoApprove,
    approvalTimeoutMs: timeoutSeconds * 1000,
    rewriteBlockTags: upstreamKind === 'light-client' && !flags['no-rewrite-tags'],
    remote,
    activation,
    push,
    settingsFile: join(dataDir, 'settings.json'),
    onPending: approval => {
      const bar = '━'.repeat(60);
      console.error(`\n${bar}\nKaiSign approval #${approval.id}  [${approval.clearSign.verdict.toUpperCase()}]  ${approval.clearSign.intent}\n${bar}`);
      console.error(`From ${approval.tx.from}  nonce ${approval.tx.nonce}  value ${formatEther(approval.tx.value)} ${nativeSymbol(approval.tx.chainId)}`
        + (approval.tx.maxFeePerGas ? `  max fee ${formatUnits(approval.tx.maxFeePerGas, 'gwei')} gwei` : ''));
      console.error(approval.clearSign.text.trimEnd());
      console.error(`\n→ Approve at ${pageUrl()}${interactive ? '  or type  y (approve) / n (reject)  + Enter' : ''}`);
      process.stdout.write('\x07');
    }
  });

  const { port: boundPort } = await gateway.listen(port, host);
  activation?.start();
  const chainHint = await fetch(upstream, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
    signal: AbortSignal.timeout(5000)
  }).then(r => r.json() as Promise<{ result?: string }>).then(r => (r.result ? Number(BigInt(r.result)) : undefined)).catch(() => undefined);

  console.error([
    'KaiSign Wallet RPC is running',
    `  Wallet RPC URL : ${remote ? walletUrl() : `http://127.0.0.1:${boundPort}`}${chainHint !== undefined ? `   (chain ID ${chainHint})` : ''}`,
    `  Approvals page : ${remote ? pageUrl() : `http://127.0.0.1:${boundPort}/`}`,
    `  Mode           : ${remote ? `remote (listening on ${host}:${boundPort}, path secrets required)` : 'local (loopback only)'}`,
    `  Activation fee : ${fee ? `${fee.amount} to ${fee.recipient} (verified on-chain by this node)` : 'none'}`,
    `  Upstream       : ${redactUrl(upstream)} (${upstreamKind === 'light-client' ? 'Nethermind light client' : 'RPC provider'})${chainHint === undefined ? '   (not reachable yet — the gateway will retry)' : ''}`,
    `  Rendering      : Level 1 ${publicSourcesEnabled() ? 'EF registry + Sourcify' : 'off'} → Level 2 KaiSign registry → Level 3 ${aiExplainer.available ? `AI (${aiExplainer.model})` : 'copy-prompt (set ANTHROPIC_API_KEY for in-app AI)'}`,
    `  Auto-approve   : ${autoApprove === 'safe' ? 'SAFE verdicts (fully decoded + registry-attested)' : 'off — every transaction needs a click'}`,
    `  Timeout        : ${gateway.approvalTimeoutSeconds}s (change on the approvals page; ${MIN_APPROVAL_TIMEOUT_SECONDS}-${MAX_APPROVAL_TIMEOUT_SECONDS}s), then the wallet sees "rejected"`,
    `  Notifications  : ${push ? `Web Push on (${push.count} device${push.count === 1 ? '' : 's'}) — enable on the approvals page` : 'off'}`
  ].join('\n'));

  if (flags.open) openBrowser(`http://127.0.0.1:${boundPort}/`);

  if (interactive) {
    const rl = createInterface({ input: process.stdin });
    rl.on('line', line => {
      const [answer, id] = line.trim().toLowerCase().split(/\s+/);
      const target = id ?? gateway.oldestPending()?.id;
      if (!target || !answer) return;
      if (['y', 'yes', 'a', 'approve'].includes(answer)) {
        const a = gateway.list().pending.find(p => p.id === target);
        if (a?.clearSign.verdict === 'reject' && answer !== 'approve') {
          console.error(`#${target} could NOT be clear-signed. Type "approve ${target}" to broadcast it anyway.`);
          return;
        }
        if (!gateway.decide(target, true, 'terminal')) console.error(`No waiting transaction #${target}`);
      } else if (['n', 'no', 'r', 'reject'].includes(answer)) {
        if (!gateway.decide(target, false, 'terminal', 'rejected in terminal')) console.error(`No waiting transaction #${target}`);
      }
    });
  }

  const shutdown = () => { void gateway.close().then(() => process.exit(0)); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

/** Shared endpoint: one public URL, a private channel per user (see src/shared-hub.ts). */
async function runShared(cfg: { upstream: string; upstreamKind: 'light-client' | 'rpc'; port: number; host: string; timeoutSeconds: number }): Promise<void> {
  // The AI sees transaction data: on a shared endpoint it is opt-in (KAISIGN_SHARED_AI=on).
  if (!/^(1|true|on|yes)$/i.test(process.env.KAISIGN_SHARED_AI ?? '')) process.env.KAISIGN_AI = 'off';
  const { SharedRpcHub } = await import('./shared-hub.js');
  const dataDir = writableDataDir(process.env.KAISIGN_DATA_DIR ?? '.kaisign');
  const pushOn = !/^(0|false|off|no)$/i.test(process.env.KAISIGN_PUSH ?? '');
  const notice = process.env.KAISIGN_BETA_NOTICE?.trim()
    || 'Shared endpoint, may reset or go offline at any time. Keep a backup RPC in your wallet.';
  const hub = new SharedRpcHub({
    upstream: cfg.upstream,
    upstreamKind: cfg.upstreamKind,
    approvalTimeoutMs: cfg.timeoutSeconds * 1000,
    notice,
    push: pushOn ? { dir: join(dataDir, 'channels'), keys: loadOrCreateVapidKeys(join(dataDir, 'vapid.json')) } : undefined,
    maxChannels: Number(process.env.KAISIGN_SHARED_MAX_CHANNELS ?? 5000),
    newChannelsPerMinute: Number(process.env.KAISIGN_SHARED_NEW_PER_MINUTE ?? 300),
    rate: {
      perSecond: Number(process.env.KAISIGN_SHARED_RATE ?? 20),
      burst: Number(process.env.KAISIGN_SHARED_BURST ?? 200)
    }
  });
  if (cfg.upstreamKind === 'light-client') lightClients.add({ url: cfg.upstream });
  const { port } = await hub.listen(cfg.port, cfg.host);
  console.error([
    'KaiSign shared RPC is running',
    `  Listening      : ${cfg.host}:${port} (one private channel per user, no accounts)`,
    `  Start page     : ${process.env.KAISIGN_PUBLIC_URL ? process.env.KAISIGN_PUBLIC_URL.replace(/\/+$/, '') + '/' : '/'} (each user creates a channel there)`,
    `  Upstream       : ${redactUrl(cfg.upstream)} (${cfg.upstreamKind === 'light-client' ? 'Nethermind light client' : 'RPC provider'})`,
    `  Rendering      : Level 1 ${publicSourcesEnabled() ? 'EF registry + Sourcify' : 'off'} → Level 2 KaiSign registry → Level 3 ${aiExplainer.available ? `AI (${aiExplainer.model})` : 'copy-prompt'}`,
    `  Timeout        : ${cfg.timeoutSeconds}s per approval`,
    `  Notifications  : ${pushOn ? 'Web Push (per channel, opt-in on the approval page)' : 'off'}`,
    `  Privacy        : client IPs are never read; logs are aggregate counts only`,
    `  Notice         : ${notice}`
  ].join('\n'));
  const shutdown = () => { void hub.close().then(() => process.exit(0)); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(error => {
    console.error('Failed to start KaiSign Wallet RPC:', error);
    process.exit(1);
  });
}

