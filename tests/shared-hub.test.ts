import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import { readFileSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wallet, Transaction } from 'ethers';
import { SharedRpcHub, channelIdFor, landingPage } from '../src/shared-hub.js';
import type { ClearSignView } from '../src/wallet-rpc.js';

const CHAIN = 11155111;
const wallet = new Wallet('0x' + '22'.repeat(32));
const KEY_A = 'A'.repeat(20) + '_' + 'a'.repeat(22); // 43 url-safe chars
const KEY_B = 'B'.repeat(20) + '-' + 'b'.repeat(22);

function upstreamServer(sent: string[]): Server {
  return createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const { id, method, params } = JSON.parse(body);
      const reply = (payload: object) => res.end(JSON.stringify({ jsonrpc: '2.0', id, ...payload }));
      if (method === 'eth_chainId') return reply({ result: '0x' + CHAIN.toString(16) });
      if (method === 'eth_blockNumber') return reply({ result: '0x10' });
      if (method === 'eth_sendRawTransaction') { sent.push(params[0]); return reply({ result: Transaction.from(params[0]).hash }); }
      return reply({ error: { code: -32601, message: 'method not found' } });
    });
  });
}

function signed(nonce = 0): Promise<string> {
  return wallet.signTransaction({
    type: 2, chainId: CHAIN, nonce, to: '0x1111111111111111111111111111111111111111', value: 1n, data: '0x',
    gasLimit: 21000n, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n
  });
}

const view = (): ClearSignView => ({ verdict: 'review', reason: 'test', intent: 'Send 1 wei', text: 'test\n', warnings: [] });

describe('shared endpoint (per-user channels)', () => {
  let upstream: Server;
  let hub: SharedRpcHub;
  let base: string;
  let sent: string[];
  let logs: string[];

  async function start(extra: Partial<ConstructorParameters<typeof SharedRpcHub>[0]> = {}) {
    hub = new SharedRpcHub({
      upstream: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
      clearSign: async () => view(),
      notice: 'Test beta <b>notice</b>',
      log: m => logs.push(m),
      statsIntervalSeconds: 0,
      ...extra
    });
    const { port } = await hub.listen(0);
    base = `http://127.0.0.1:${port}`;
  }

  const rpc = (channel: string, body: object) => fetch(`${base}/rpc/${channel}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const owner = (key: string, path: string, init: RequestInit = {}) => fetch(`${base}/a/${key}${path}`, {
    ...init, headers: { 'X-KaiSign-Token': key, 'Content-Type': 'application/json', ...(init.headers ?? {}) }
  });
  async function waitForPending(key: string): Promise<{ id: string }[]> {
    for (let i = 0; i < 100; i++) {
      const list = await owner(key, '/approvals').then(r => r.json()) as { pending: { id: string }[] };
      if (list.pending.length) return list.pending;
      await new Promise(r => setTimeout(r, 20));
    }
    throw new Error('no pending approval');
  }

  beforeEach(async () => {
    sent = [];
    logs = [];
    upstream = upstreamServer(sent);
    await new Promise<void>(r => upstream.listen(0, '127.0.0.1', () => r()));
  });

  afterEach(async () => {
    await hub?.close();
    await new Promise<void>(r => upstream.close(() => r()));
  });

  it('derives the wallet channel from the owner key one way', () => {
    const a = channelIdFor(KEY_A);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(channelIdFor(KEY_A)).toBe(a);
    expect(channelIdFor(KEY_B)).not.toBe(a);
  });

  it('serves a beta-labelled start page that only loads its own resources', async () => {
    await start();
    const res = await fetch(`${base}/`);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain('<strong>BETA</strong> · Test beta &lt;b&gt;notice&lt;/b&gt;');
    expect(res.headers.get('content-security-policy')).toContain("connect-src 'self'");
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(html).not.toMatch(/https?:\/\/(?!www\.w3\.org)/);
    // The inline script must parse (the page is a TS template string).
    const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(landingPage('n', 'x'))![1];
    expect(() => new Function(script)).not.toThrow();
  });

  it('keeps channels isolated and relays only after the owner approves', async () => {
    await start();
    const page = await fetch(`${base}/a/${KEY_A}/`).then(r => r.text());
    expect(page).toContain('<strong>BETA</strong>');

    const status = await owner(KEY_A, '/status').then(r => r.json()) as { walletRpcPath: string; chainId: number };
    expect(status.walletRpcPath).toBe(`/rpc/${channelIdFor(KEY_A)}`);
    expect(status.chainId).toBe(CHAIN);

    const sending = rpc(channelIdFor(KEY_A), { jsonrpc: '2.0', id: 7, method: 'eth_sendRawTransaction', params: [await signed()] });
    const [pending] = await waitForPending(KEY_A);

    // Another channel's owner sees nothing and cannot decide, even with A's approval id.
    const other = await owner(KEY_B, '/approvals').then(r => r.json()) as { pending: unknown[] };
    expect(other.pending).toHaveLength(0);
    expect((await owner(KEY_B, `/approvals/${pending.id}/approve`, { method: 'POST' })).status).toBe(404);
    // B's key does not open A's owner API.
    expect((await fetch(`${base}/a/${KEY_A}/approvals`, { headers: { 'X-KaiSign-Token': KEY_B } })).status).toBe(403);
    expect(sent).toHaveLength(0);

    expect((await owner(KEY_A, `/approvals/${pending.id}/approve`, { method: 'POST' })).status).toBe(200);
    const result = await sending.then(r => r.json()) as { id: number; result: string };
    expect(result.id).toBe(7);
    expect(result.result).toBe(Transaction.from(sent[0]).hash);
  });

  it('refuses malformed secrets and foreign websites', async () => {
    await start();
    expect((await rpc('short', { jsonrpc: '2.0', id: 1, method: 'eth_chainId' })).status).toBe(404);
    expect((await fetch(`${base}/a/short/`)).status).toBe(404);
    const redirect = await fetch(`${base}/a/${KEY_A}`, { redirect: 'manual' });
    expect(redirect.status).toBe(308);
    expect(redirect.headers.get('location')).toBe(`/a/${KEY_A}/`);
    const evil = await fetch(`${base}/rpc/${channelIdFor(KEY_A)}`, {
      method: 'POST', headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' }, body: '{}'
    });
    expect(evil.status).toBe(403);
  });

  it('rate-limits a channel without looking at the client', async () => {
    await start({ rate: { perSecond: 0.001, burst: 3 } });
    const ch = channelIdFor(KEY_A);
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await rpc(ch, { jsonrpc: '2.0', id: i, method: 'eth_chainId' })).status);
    expect(codes).toEqual([200, 200, 200, 429, 429]);
    // Another channel has its own bucket.
    expect((await rpc(channelIdFor(KEY_B), { jsonrpc: '2.0', id: 1, method: 'eth_chainId' })).status).toBe(200);
  });

  it('caps waiting approvals per channel', async () => {
    await start({ maxPendingPerChannel: 1 });
    const ch = channelIdFor(KEY_A);
    const first = rpc(ch, { jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: [await signed(0)] });
    await waitForPending(KEY_A);
    const second = await rpc(ch, { jsonrpc: '2.0', id: 2, method: 'eth_sendRawTransaction', params: [await signed(1)] }).then(r => r.json()) as { error: { code: number } };
    expect(second.error.code).toBe(-32005);
    const [p] = await waitForPending(KEY_A);
    await owner(KEY_A, `/approvals/${p.id}/reject`, { method: 'POST' });
    expect(((await first.then(r => r.json())) as { error: { code: number } }).error.code).toBe(4001);
  });

  it('refuses new channels at capacity and frees idle ones', async () => {
    await start({ maxChannels: 1, newChannelsPerMinute: 100 });
    expect((await rpc(channelIdFor(KEY_A), { jsonrpc: '2.0', id: 1, method: 'eth_chainId' })).status).toBe(200);
    // A is idle with nothing waiting, so it is dropped to make room.
    expect((await rpc(channelIdFor(KEY_B), { jsonrpc: '2.0', id: 1, method: 'eth_chainId' })).status).toBe(200);
    expect(hub.channelCount).toBe(1);

    await hub.close();
    await start({ newChannelsPerMinute: 1 });
    expect((await rpc(channelIdFor(KEY_A), { jsonrpc: '2.0', id: 1, method: 'eth_chainId' })).status).toBe(200);
    expect((await rpc(channelIdFor(KEY_B), { jsonrpc: '2.0', id: 1, method: 'eth_chainId' })).status).toBe(503);
  });

  it('writes nothing to disk for a channel until its owner enables notifications', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kaisign-shared-'));
    await start({ push: { dir, keys: { publicKey: 'BPub', privateKey: 'priv' } } });
    await rpc(channelIdFor(KEY_A), { jsonrpc: '2.0', id: 1, method: 'eth_chainId' });
    const key = await owner(KEY_A, '/push/key').then(r => r.json()) as { publicKey: string };
    expect(key.publicKey).toBe('BPub');
    expect(readdirSync(dir)).toHaveLength(0);
    const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'p', auth: 'a' } };
    expect((await owner(KEY_A, '/push/subscribe', { method: 'POST', body: JSON.stringify(sub) })).status).toBe(200);
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    // The file name is not the wallet URL secret, and the shared private key is not copied in.
    expect(files[0]).not.toContain(channelIdFor(KEY_A));
    expect(readFileSync(join(dir, files[0]), 'utf8')).not.toContain('priv');
  });

  it('never logs per-transaction details or reads client addresses', async () => {
    await start();
    const sending = rpc(channelIdFor(KEY_A), { jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: [await signed()] });
    const [p] = await waitForPending(KEY_A);
    await owner(KEY_A, `/approvals/${p.id}/approve`, { method: 'POST' });
    await sending;
    const joined = logs.join('\n');
    expect(joined).not.toContain(wallet.address.slice(2, 10).toLowerCase());
    expect(joined).not.toMatch(/0x[0-9a-f]{64}/i);
    expect(joined).not.toContain(channelIdFor(KEY_A));

    for (const file of ['src/shared-hub.ts', 'src/wallet-rpc.ts']) {
      const source = readFileSync(file, 'utf8').replace(/^\s*(\/\/|\*).*$/gm, '');
      expect(source).not.toMatch(/remoteAddress|x-forwarded-for|x-real-ip|proxy_protocol/i);
    }
  });
});
