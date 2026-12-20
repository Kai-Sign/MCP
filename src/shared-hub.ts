/**
 * Shared KaiSign endpoint: one public URL, many private channels, no accounts.
 *
 * How a channel works
 *   - The browser makes a random owner key K (256 bits) and opens /a/K/. That page is the
 *     user's approval app (add it to the Home Screen; its address is the key).
 *   - The wallet RPC URL is /rpc/R with R = base64url(sha256("kaisign-channel:" + K)).
 *     The server derives R from K, never the other way round, so a leaked wallet URL can
 *     queue transactions but cannot see or approve them.
 *   - Each channel gets its own in-memory gateway (approvals, nonces, timeout). Idle
 *     channels are dropped; only push subscriptions (if enabled by the owner) touch disk.
 *
 * Privacy rules this file keeps
 *   - It never reads the client address (socket.remoteAddress, X-Forwarded-For, PROXY
 *     protocol). Rate limits are per channel and global, not per IP.
 *   - It logs aggregate counts only: no channel ids, addresses, hashes or request lines.
 */

import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Transaction } from 'ethers';
import { PushNotifier } from './services/push.js';
import type { ClearSignView } from './services/rendering-levels.js';
import { WalletRpcGateway, type Approval, type RouteTarget } from './wallet-rpc.js';

const ASSETS_DIR = fileURLToPath(new URL('../assets/', import.meta.url));

/** 256-bit keys as unpadded base64url are 43 characters; accept a little more for future formats. */
const KEY_RE = /^[A-Za-z0-9_-]{43,86}$/;
const CHANNEL_RE = /^[A-Za-z0-9_-]{43}$/;

export function channelIdFor(ownerKey: string): string {
  return createHash('sha256').update(`kaisign-channel:${ownerKey}`).digest('base64url');
}

export interface SharedHubOptions {
  upstream: string;
  upstreamKind?: 'light-client' | 'rpc';
  approvalTimeoutMs?: number;
  /** Banner on every page, e.g. "shared beta on Oasis testnet ROFL — may reset" */
  notice?: string;
  /** Persist push subscriptions per channel here (omit: notifications off) */
  push?: { dir: string; keys: { publicKey: string; privateKey: string } };
  maxChannels?: number;
  /** Drop a channel's in-memory state after this long without requests or waiting approvals */
  idleMs?: number;
  /** Per-channel token bucket: sustained requests per second and burst size */
  rate?: { perSecond: number; burst: number };
  /** New channels the whole hub accepts per minute (bounds memory abuse without IPs) */
  newChannelsPerMinute?: number;
  maxPendingPerChannel?: number;
  clearSign?: (tx: Transaction, chainId: number) => Promise<ClearSignView>;
  explain?: (view: ClearSignView) => Promise<ClearSignView>;
  log?: (message: string) => void;
  /** Seconds between aggregate stats lines (0 = off) */
  statsIntervalSeconds?: number;
}

interface Channel {
  gateway: WalletRpcGateway;
  lastSeen: number;
  tokens: number;
  refilledAt: number;
}

export class SharedRpcHub {
  readonly server: Server;
  private readonly channels = new Map<string, Channel>();
  private readonly opts: Required<Omit<SharedHubOptions, 'push' | 'clearSign' | 'explain' | 'notice' | 'approvalTimeoutMs'>>
    & Pick<SharedHubOptions, 'push' | 'clearSign' | 'explain' | 'notice' | 'approvalTimeoutMs'>;
  private createdThisMinute = 0;
  private minuteStart = Date.now();
  private stats = { channelsCreated: 0, approvals: 0, rateLimited: 0, refusedFull: 0 };
  private sweeper?: NodeJS.Timeout;
  private statsTimer?: NodeJS.Timeout;

  constructor(options: SharedHubOptions) {
    this.opts = {
      upstream: options.upstream,
      upstreamKind: options.upstreamKind ?? 'rpc',
      approvalTimeoutMs: options.approvalTimeoutMs,
      notice: options.notice,
      push: options.push,
      maxChannels: options.maxChannels ?? 5000,
      idleMs: options.idleMs ?? 30 * 60_000,
      rate: options.rate ?? { perSecond: 20, burst: 200 },
      newChannelsPerMinute: options.newChannelsPerMinute ?? 300,
      maxPendingPerChannel: options.maxPendingPerChannel ?? 10,
      clearSign: options.clearSign,
      explain: options.explain,
      log: options.log ?? ((message: string) => console.error(message)),
      statsIntervalSeconds: options.statsIntervalSeconds ?? 900
    };
    this.server = createServer((req, res) => {
      this.handle(req, res).catch(error => {
        this.opts.log(`[shared] request failed: ${error instanceof Error ? error.message : String(error)}`);
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end();
      });
    });
  }

  get channelCount(): number {
    return this.channels.size;
  }

  listen(port: number, host = '127.0.0.1'): Promise<{ port: number; host: string }> {
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref();
    if (this.opts.statsIntervalSeconds > 0) {
      this.statsTimer = setInterval(() => this.logStats(), this.opts.statsIntervalSeconds * 1000);
      this.statsTimer.unref();
    }
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => {
        const address = this.server.address();
        resolve({ port: typeof address === 'object' && address ? address.port : port, host });
      });
    });
  }

  async close(): Promise<void> {
    if (this.sweeper) clearInterval(this.sweeper);
    if (this.statsTimer) clearInterval(this.statsTimer);
    await Promise.all([...this.channels.values()].map(c => c.gateway.close().catch(() => undefined)));
    this.channels.clear();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
  }

  /** Remove idle channels that have nothing waiting. */
  sweep(now = Date.now()): void {
    for (const [id, channel] of this.channels) {
      if (now - channel.lastSeen > this.opts.idleMs && channel.gateway.list().pending.length === 0) {
        void channel.gateway.close().catch(() => undefined);
        this.channels.delete(id);
      }
    }
  }

  private logStats(): void {
    const s = this.stats;
    this.opts.log(`[shared] channels=${this.channels.size} created=${s.channelsCreated} approvals=${s.approvals} rate-limited=${s.rateLimited} refused-full=${s.refusedFull}`);
    this.stats = { channelsCreated: 0, approvals: 0, rateLimited: 0, refusedFull: 0 };
  }

  private channel(id: string): Channel | undefined {
    const existing = this.channels.get(id);
    if (existing) return existing;

    const now = Date.now();
    if (now - this.minuteStart >= 60_000) {
      this.minuteStart = now;
      this.createdThisMinute = 0;
    }
    if (this.createdThisMinute >= this.opts.newChannelsPerMinute) return undefined;
    if (this.channels.size >= this.opts.maxChannels) {
      this.sweep(now + this.opts.idleMs); // drop every channel with nothing waiting, oldest first
      if (this.channels.size >= this.opts.maxChannels) return undefined;
    }
    this.createdThisMinute++;
    this.stats.channelsCreated++;

    const push = this.opts.push
      ? new PushNotifier(
        // Hash again so the file name is not the wallet URL secret itself.
        join(this.opts.push.dir, `${createHash('sha256').update(id).digest('hex').slice(0, 40)}.json`),
        undefined,
        undefined,
        message => this.opts.log(message.replace(/https?:\/\/\S+/g, '<url>')),
        this.opts.push.keys
      )
      : undefined;

    const gateway = new WalletRpcGateway({
      upstream: this.opts.upstream,
      upstreamKind: this.opts.upstreamKind,
      rewriteBlockTags: this.opts.upstreamKind === 'light-client',
      approvalTimeoutMs: this.opts.approvalTimeoutMs,
      maxPending: this.opts.maxPendingPerChannel,
      notice: this.opts.notice,
      push,
      clearSign: this.opts.clearSign,
      explain: this.opts.explain,
      // Per-approval lines carry tx details: keep them out of the (unencrypted) host logs.
      log: message => { if (!/^\[wallet-rpc\] #/.test(message)) this.opts.log(message); },
      onPending: (_: Approval) => { this.stats.approvals++; }
    });
    const channel: Channel = { gateway, lastSeen: now, tokens: this.opts.rate.burst, refilledAt: now };
    this.channels.set(id, channel);
    return channel;
  }

  private take(channel: Channel, cost: number): boolean {
    const now = Date.now();
    channel.tokens = Math.min(this.opts.rate.burst, channel.tokens + ((now - channel.refilledAt) / 1000) * this.opts.rate.perSecond);
    channel.refilledAt = now;
    if (channel.tokens < cost) return false;
    channel.tokens -= cost;
    return true;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const host = req.headers.host;

    if (req.method === 'GET' && url.pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end('{"ok":true}');
      return;
    }

    // Same browser rules as remote mode: wallet extensions and this site only.
    const origin = req.headers.origin;
    const extension = origin ? /^(chrome-extension|moz-extension|safari-web-extension|ms-browser-extension):\/\//.test(origin) : false;
    let selfOrigin = false;
    if (origin && host) {
      try {
        const o = new URL(origin);
        selfOrigin = (o.protocol === 'https:' || o.protocol === 'http:') && o.host === host;
      } catch { /* not a URL */ }
    }
    if (origin && !extension && !selfOrigin) {
      res.writeHead(403, { 'Content-Type': 'text/plain' }).end('origin not allowed');
      return;
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, extension && origin ? {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        Vary: 'Origin'
      } : {}).end();
      return;
    }

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      sendLanding(res, this.opts.notice);
      return;
    }
    const icon = /^\/(icon-(180|192|512)\.png|favicon\.ico)$/.exec(url.pathname);
    if (req.method === 'GET' && icon) {
      try {
        const png = readFileSync(`${ASSETS_DIR}icon-${icon[2] ?? '192'}.png`);
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' }).end(png);
      } catch {
        res.writeHead(404).end();
      }
      return;
    }

    const [, head, secret, ...rest] = url.pathname.split('/');
    let channelId: string;
    let target: RouteTarget;
    let ownerKey = '';
    if (head === 'rpc' && secret && rest.length === 0 && CHANNEL_RE.test(secret)) {
      channelId = secret;
      target = { kind: 'rpc' };
    } else if (head === 'a' && secret && KEY_RE.test(secret)) {
      if (rest.length === 0) {
        // /a/<key> → /a/<key>/ so relative app files (manifest, sw.js) resolve under the key.
        res.writeHead(308, { Location: `/a/${secret}/`, 'Referrer-Policy': 'no-referrer' }).end();
        return;
      }
      ownerKey = secret;
      channelId = channelIdFor(secret);
      target = { kind: 'ui', sub: '/' + rest.join('/') };
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
      return;
    }

    const channel = this.channel(channelId);
    if (!channel) {
      this.stats.refusedFull++;
      res.writeHead(503, { 'Content-Type': 'text/plain', 'Retry-After': '60' }).end('shared endpoint is at capacity, try again in a minute');
      return;
    }
    channel.lastSeen = Date.now();

    // Owner page polling is cheap and must keep working; meter the wallet RPC side and the
    // "check a transaction" tool (it fetches public registries and may call the AI).
    const cost = target.kind === 'rpc' ? 1 : req.method === 'POST' && target.sub === '/translate' ? 10 : 0;
    if (cost > 0 && !this.take(channel, cost)) {
      this.stats.rateLimited++;
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '1', 'Cache-Control': 'no-store' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32005, message: 'rate limit exceeded for this channel' } }));
      return;
    }

    await channel.gateway.dispatch(req, res, target, {
      ownerKey,
      base: `/a/${ownerKey}`,
      rpcPath: `/rpc/${channelId}`,
      origin,
      selfOrigin
    });
  }
}

// ─── Landing page ───────────────────────────────────────────────────────────

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function sendLanding(res: ServerResponse, notice?: string): void {
  const nonce = randomBytes(16).toString('base64');
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    'Referrer-Policy': 'no-referrer'
  });
  res.end(landingPage(nonce, notice));
}

export function landingPage(nonce: string, notice?: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>KaiSign RPC</title>
<link rel="icon" type="image/png" href="/icon-192.png">
<meta name="theme-color" content="#16181d">
<style>
  :root { --bg:#f6f7f9; --card:#fff; --text:#16181d; --muted:#5d6470; --line:#e2e5ea; --accent:#b36b00; --btn:#16181d; --btn-text:#fff; }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#0f1115; --card:#181b21; --text:#eceef2; --muted:#9aa1ad; --line:#2a2f38; --accent:#f0a83a; --btn:#eceef2; --btn-text:#0f1115; }
  }
  * { box-sizing:border-box; }
  [hidden] { display:none !important; }
  body { margin:0; background:var(--bg); color:var(--text); font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif; }
  main { max-width:680px; margin:0 auto; padding:24px 16px 64px; }
  h1 { font-size:24px; margin:0 0 6px; }
  h2 { font-size:17px; margin:0 0 8px; }
  .muted { color:var(--muted); font-size:13px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:16px; margin-top:16px; }
  .beta { border:1.5px solid var(--accent); border-radius:10px; padding:10px 12px; margin:0 0 16px; font-size:13px; background:var(--card); overflow-wrap:anywhere; }
  .beta strong { color:var(--accent); letter-spacing:.04em; }
  button, a.btn { display:block; width:100%; text-align:center; text-decoration:none; font:600 16px system-ui,sans-serif; padding:14px; border-radius:10px; cursor:pointer; border:1.5px solid var(--btn); margin-top:10px; }
  .primary { background:var(--btn); color:var(--btn-text); }
  .secondary { background:transparent; color:var(--text); }
  ol, ul { padding-left:20px; margin:6px 0; }
  li { margin:4px 0; }
</style>
</head>
<body>
<main>
  ${notice ? `<div class="beta" role="note"><strong>BETA</strong> · ${escapeHtml(notice)}</div>` : ''}
  <h1>KaiSign RPC</h1>
  <div class="muted">A wallet RPC endpoint that shows you what a transaction does before it is sent.</div>

  <div class="card">
    <h2>Your private channel</h2>
    <div id="state" class="muted">No channel on this device yet.</div>
    <a id="open" class="btn primary" hidden>Open my approval page</a>
    <button id="create" class="primary">Create my private channel</button>
    <button id="reset" class="secondary" hidden>Make a new channel (forget this one)</button>
  </div>

  <div class="card">
    <h2>How it works</h2>
    <ol>
      <li>Create a channel. Your browser makes a random key; no account, email or wallet signature.</li>
      <li>The approval page shows your wallet RPC URL. Put it in your wallet as the network's RPC.</li>
      <li>Every transaction waits on the approval page (and as a phone notification if you enable it) with a clear-signing summary: public registries, then the KaiSign registry, then an unverified decode.</li>
      <li>Approve, and it is broadcast. Reject or ignore, and your wallet sees "rejected".</li>
    </ol>
    <div class="muted">Bookmark the approval page or add it to your Home Screen: its address is your key. Lose it and you simply make a new channel.</div>
  </div>

  <div class="card">
    <h2>Privacy</h2>
    <ul>
      <li>No accounts. The server never reads or logs your IP address; limits are per channel.</li>
      <li>The server keeps your channel in memory only. Phone notification subscriptions are stored (encrypted) if you turn them on.</li>
      <li>Your wallet signs on your device. This endpoint can delay or refuse a transaction, but cannot change one.</li>
      <li>The upstream RPC provider still sees your transactions and reads, as with any RPC.</li>
    </ul>
  </div>
</main>
<script nonce="${nonce}">
const KEY_NAME = 'kaisign-owner-key';
const get = () => { try { return localStorage.getItem(KEY_NAME); } catch { return null; } };
const set = v => { try { v ? localStorage.setItem(KEY_NAME, v) : localStorage.removeItem(KEY_NAME); } catch {} };
function newKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
}
function render() {
  const key = get();
  const open = document.getElementById('open');
  document.getElementById('create').hidden = Boolean(key);
  document.getElementById('reset').hidden = !key;
  open.hidden = !key;
  if (key) {
    open.href = '/a/' + key + '/';
    document.getElementById('state').textContent = 'This device has a channel. Open the approval page to see your wallet RPC URL.';
  } else {
    document.getElementById('state').textContent = 'No channel on this device yet.';
  }
}
document.getElementById('create').onclick = () => { const key = newKey(); set(key); location.href = '/a/' + key + '/'; };
document.getElementById('reset').onclick = () => {
  if (!confirm('Forget this channel? Wallets still using its RPC URL will stop getting approvals here.')) return;
  set(null); render();
};
render();
</script>
</body>
</html>`;
}
