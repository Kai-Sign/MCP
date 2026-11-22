import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wallet, Transaction } from 'ethers';
import webpush from 'web-push';
import { PushNotifier, isPushEndpoint, type PushMessage } from '../src/services/push.js';
import { WalletRpcGateway, clampTimeoutSeconds, DEFAULT_APPROVAL_TIMEOUT_SECONDS } from '../src/wallet-rpc.js';

const wallet = new Wallet('0x' + '33'.repeat(32));
const KEY = 'k'.repeat(40);
const TOKEN = 't'.repeat(40);

function subscription(endpoint = 'https://web.push.apple.com/QGuQyavXutnMH') {
  // Real P-256 public key + auth secret, as a browser would produce.
  const { publicKey } = webpush.generateVAPIDKeys();
  return { endpoint, keys: { p256dh: publicKey, auth: Buffer.alloc(16, 7).toString('base64url') } };
}

describe('PushNotifier', () => {
  let file: string;
  beforeEach(() => { file = join(mkdtempSync(join(tmpdir(), 'kaisign-push-')), 'push.json'); });

  it('generates and persists its own VAPID keys', () => {
    const a = new PushNotifier(file);
    const b = new PushNotifier(file);
    expect(a.publicKey).toMatch(/^[A-Za-z0-9_-]{80,}$/);
    expect(b.publicKey).toBe(a.publicKey);
    expect(JSON.parse(readFileSync(file, 'utf8')).privateKey).toBeTruthy();
  });

  it('accepts only real push-service endpoints', () => {
    const n = new PushNotifier(file);
    expect(isPushEndpoint('https://web.push.apple.com/abc')).toBe(true);
    expect(isPushEndpoint('https://fcm.googleapis.com/fcm/send/abc')).toBe(true);
    expect(isPushEndpoint('https://evil.example/abc')).toBe(false);
    expect(isPushEndpoint('http://web.push.apple.com/abc')).toBe(false);
    expect(() => n.subscribe(subscription('https://169.254.169.254/latest'))).toThrow();
    n.subscribe(subscription());
    expect(n.count).toBe(1);
  });

  it('sends signed, encrypted pushes and drops expired devices', async () => {
    const sent: Array<{ endpoint: string; payload: string; options: any }> = [];
    const n = new PushNotifier(file, undefined, async (sub, payload, options) => {
      sent.push({ endpoint: sub.endpoint, payload, options });
      if (sub.endpoint.endsWith('gone')) throw Object.assign(new Error('gone'), { statusCode: 410 });
    }, () => {});
    n.subscribe(subscription('https://web.push.apple.com/live'));
    n.subscribe(subscription('https://web.push.apple.com/gone'));
    const delivered = await n.notify({ type: 'show', tag: 'kaisign-1', title: 't', body: 'b' }, 120);
    expect(delivered).toBe(1);
    expect(n.count).toBe(1);
    expect(sent[0].options.vapidDetails.publicKey).toBe(n.publicKey);
    expect(sent[0].options.TTL).toBe(120);
    expect(sent[0].options.urgency).toBe('high');
  });

  it('really encrypts with web-push (RFC 8291) for a browser key', () => {
    const n = new PushNotifier(file);
    const sub = subscription();
    const details = webpush.generateRequestDetails(sub, 'hello', {
      vapidDetails: { subject: 'https://github.com/Kai-Sign/MCP', publicKey: n.publicKey, privateKey: JSON.parse(readFileSync(file, 'utf8')).privateKey }
    });
    expect(details.headers['Content-Encoding']).toBe('aes128gcm');
    expect(String(details.headers.Authorization)).toMatch(/^vapid t=/);
    expect(Buffer.from(details.body as Buffer).includes(Buffer.from('hello'))).toBe(false);
  });
});

describe('approval timeout and phone notifications', () => {
  let upstream: Server;
  let gateway: WalletRpcGateway | undefined;
  let base: string;
  let pushes: PushMessage[];
  let dir: string;

  async function start(timeoutMs?: number) {
    dir = mkdtempSync(join(tmpdir(), 'kaisign-gw-'));
    const push = new PushNotifier(join(dir, 'push.json'), undefined, async (_s, p) => { pushes.push(JSON.parse(p)); }, () => {});
    push.subscribe(subscription());
    gateway = new WalletRpcGateway({
      upstream: `http://127.0.0.1:${(upstream.address() as any).port}`,
      remote: { rpcToken: TOKEN, approvalKey: KEY },
      push,
      settingsFile: join(dir, 'settings.json'),
      approvalTimeoutMs: timeoutMs,
      clearSign: async () => ({ verdict: 'safe', reason: '', intent: 'Transfer 1.00 USDC', text: '', warnings: [] }),
      log: () => {}
    });
    base = `http://127.0.0.1:${(await gateway!.listen(0)).port}`;
  }

  beforeEach(async () => {
    gateway = undefined;
    pushes = [];
    upstream = createServer((req, res) => {
      let b = ''; req.on('data', c => { b += c; });
      req.on('end', () => { const { id, method, params } = JSON.parse(b); res.end(JSON.stringify({ jsonrpc: '2.0', id, result: method === 'eth_chainId' ? '0x1' : Transaction.from(params[0]).hash })); });
    });
    await new Promise<void>(r => upstream.listen(0, '127.0.0.1', () => r()));
  });
  afterEach(async () => {
    await gateway?.close();
    await new Promise<void>(r => upstream.close(() => r()));
  });

  const owner = (path: string, init: RequestInit = {}) =>
    fetch(`${base}/a/${KEY}${path}`, { ...init, headers: { 'X-KaiSign-Token': KEY, 'Content-Type': 'application/json', ...(init.headers ?? {}) } });

  /** Returns { reply } so awaiting send() does not wait for the approval itself. */
  async function send(): Promise<{ reply: Promise<any> }> {
    const raw = await wallet.signTransaction({ type: 2, chainId: 1, nonce: 0, to: '0x1111111111111111111111111111111111111111', data: '0x12345678', gasLimit: 50000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n });
    return { reply: fetch(`${base}/rpc/${TOKEN}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: [raw] }) }).then(r => r.json()) };
  }

  it('defaults to 3 minutes and clamps to 30 s..30 min', () => {
    expect(DEFAULT_APPROVAL_TIMEOUT_SECONDS).toBe(180);
    expect(clampTimeoutSeconds(5)).toBe(30);
    expect(clampTimeoutSeconds(99999)).toBe(1800);
    expect(clampTimeoutSeconds(Number.NaN)).toBe(180);
  });

  it('pushes to the phone when a transaction waits and clears it when decided', async () => {
    await start();
    const { reply } = await send();
    await new Promise(r => setTimeout(r, 50));
    expect(pushes[0]).toMatchObject({ type: 'show', tag: 'kaisign-1', title: 'SAFE · Approve transaction?', body: 'Transfer 1.00 USDC' });
    const pending = gateway!.list().pending[0];
    expect(pending.expiresAt! - pending.createdAt).toBeGreaterThanOrEqual(179_000);
    gateway!.decide('1', true, 'browser');
    expect((await reply).result).toMatch(/^0x/);
    expect(pushes.at(-1)).toEqual({ type: 'close', tag: 'kaisign-1' });
  });

  it('changes the timeout from the page, persists it, and extends a waiting approval', async () => {
    await start();
    const changed = await (await owner('/settings', { method: 'POST', body: JSON.stringify({ approvalTimeoutSeconds: 600 }) })).json();
    expect(changed.approvalTimeoutSeconds).toBe(600);
    expect(JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')).approvalTimeoutSeconds).toBe(600);
    expect((await owner('/settings', { method: 'POST', body: '{"approvalTimeoutSeconds":"soon"}' })).status).toBe(400);

    const { reply } = await send();
    await new Promise(r => setTimeout(r, 50));
    const before = gateway!.list().pending[0].expiresAt!;
    const ext = await (await owner('/approvals/1/extend', { method: 'POST' })).json();
    expect(ext.expiresAt - before).toBeGreaterThanOrEqual(59_000);
    gateway!.decide('1', false, 'browser');
    await reply;

    // A new gateway on the same data dir keeps the owner's choice.
    const again = new WalletRpcGateway({ upstream: 'http://127.0.0.1:1', settingsFile: join(dir, 'settings.json') });
    expect(again.approvalTimeoutSeconds).toBe(600);
  });

  it('auto-rejects at the deadline', async () => {
    await start(300);
    const reply = await (await send()).reply;
    expect(reply.error.code).toBe(4001);
    expect(reply.error.message).toContain('timed out');
  });

  it('serves the Home Screen app files under the secret path', async () => {
    await start();
    const manifest = await (await fetch(`${base}/a/${KEY}/manifest.webmanifest`)).json();
    expect(manifest.start_url).toBe(`/a/${KEY}/`);
    expect(manifest.display).toBe('standalone');
    const sw = await fetch(`${base}/a/${KEY}/sw.js`);
    expect(sw.headers.get('content-type')).toContain('javascript');
    expect(await sw.text()).toContain('showNotification');
    expect((await fetch(`${base}/a/${KEY}/icon-180.png`)).headers.get('content-type')).toBe('image/png');
    expect((await fetch(`${base}/a/${TOKEN}/sw.js`)).status).toBe(404);
    expect((await owner('/push/key')).status).toBe(200);
    expect((await fetch(`${base}/a/${KEY}/push/key`)).status).toBe(403);
  });
});
