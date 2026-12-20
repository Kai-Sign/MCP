/**
 * Web Push from the user's own node to their phone.
 *
 * The node generates its own VAPID key pair on first start and sends notifications
 * directly to the browser vendor's push service (Apple, Google, Mozilla). Payloads are
 * end-to-end encrypted to the subscribed device (RFC 8291), so the push service relays
 * ciphertext only. No KaiSign server is involved.
 *
 * iPhone: Web Push works for pages added to the Home Screen (iOS 16.4+).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import webpush, { type PushSubscription } from 'web-push';

export interface PushMessage {
  /** 'show' displays a notification; 'close' removes the one with the same tag */
  type: 'show' | 'close';
  tag: string;
  title?: string;
  body?: string;
  url?: string;
}

interface PushState {
  publicKey: string;
  privateKey: string;
  subscriptions: PushSubscription[];
}

export type PushSender = (subscription: PushSubscription, payload: string, options: webpush.RequestOptions) => Promise<unknown>;

/** Only real push services: a subscription is data from the browser, keep the node from posting elsewhere. */
const PUSH_HOSTS = [
  /\.push\.apple\.com$/,
  /^fcm\.googleapis\.com$/,
  /^android\.googleapis\.com$/,
  /\.push\.services\.mozilla\.com$/,
  /\.notify\.windows\.com$/
];

export function isPushEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    return url.protocol === 'https:' && PUSH_HOSTS.some(re => re.test(url.hostname));
  } catch {
    return false;
  }
}

const MAX_SUBSCRIPTIONS = 10;

/** Load or create one VAPID key pair (shared endpoint: every channel signs with it). */
export function loadOrCreateVapidKeys(file: string): { publicKey: string; privateKey: string } {
  if (existsSync(file)) {
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { publicKey?: string; privateKey?: string };
    if (saved.publicKey && saved.privateKey) return { publicKey: saved.publicKey, privateKey: saved.privateKey };
  }
  const keys = webpush.generateVAPIDKeys();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(keys, null, 2), { mode: 0o600 });
  return keys;
}

export class PushNotifier {
  private state!: PushState;

  constructor(
    private readonly file: string,
    /** VAPID subject: an https: or mailto: contact. Apple rejects invalid subjects. */
    private readonly subject = process.env.KAISIGN_PUSH_SUBJECT || 'https://github.com/Kai-Sign/MCP',
    private readonly send: PushSender = (s, p, o) => webpush.sendNotification(s, p, o),
    private readonly log: (message: string) => void = message => console.error(message),
    /**
     * Shared-endpoint mode: one VAPID key pair for every channel. The file then holds this
     * channel's subscriptions only and is written on the first subscribe, never before.
     */
    private readonly sharedKeys?: { publicKey: string; privateKey: string }
  ) {
    this.load();
  }

  private load(): void {
    if (this.sharedKeys) {
      let subscriptions: PushSubscription[] = [];
      if (existsSync(this.file)) {
        try { subscriptions = (JSON.parse(readFileSync(this.file, 'utf8')) as { subscriptions?: PushSubscription[] }).subscriptions ?? []; } catch { /* start empty */ }
      }
      this.state = { ...this.sharedKeys, subscriptions };
      return;
    }
    if (existsSync(this.file)) {
      this.state = JSON.parse(readFileSync(this.file, 'utf8')) as PushState;
      return;
    }
    const keys = webpush.generateVAPIDKeys();
    this.state = { publicKey: keys.publicKey, privateKey: keys.privateKey, subscriptions: [] };
    this.save();
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const body = this.sharedKeys ? { subscriptions: this.state.subscriptions } : this.state;
    writeFileSync(this.file, JSON.stringify(body, null, 2), { mode: 0o600 });
  }

  get publicKey(): string {
    return this.state.publicKey;
  }

  get count(): number {
    return this.state.subscriptions.length;
  }

  subscribe(input: unknown): void {
    const sub = input as PushSubscription;
    if (!sub || typeof sub.endpoint !== 'string' || !isPushEndpoint(sub.endpoint)
      || typeof sub.keys?.p256dh !== 'string' || typeof sub.keys?.auth !== 'string') {
      throw new Error('not a browser push subscription');
    }
    const clean: PushSubscription = { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } };
    this.state.subscriptions = [clean, ...this.state.subscriptions.filter(s => s.endpoint !== clean.endpoint)].slice(0, MAX_SUBSCRIPTIONS);
    this.save();
  }

  unsubscribe(endpoint: string): void {
    this.state.subscriptions = this.state.subscriptions.filter(s => s.endpoint !== endpoint);
    this.save();
  }

  /** Deliver to every subscribed device; drops subscriptions the push service says are gone. */
  async notify(message: PushMessage, ttlSeconds = 300): Promise<number> {
    const payload = JSON.stringify(message);
    let delivered = 0;
    const gone: string[] = [];
    await Promise.all(this.state.subscriptions.map(async sub => {
      try {
        await this.send(sub, payload, {
          TTL: ttlSeconds,
          urgency: message.type === 'show' ? 'high' : 'normal',
          vapidDetails: { subject: this.subject, publicKey: this.state.publicKey, privateKey: this.state.privateKey },
          timeout: 10_000
        });
        delivered++;
      } catch (error) {
        const status = (error as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) gone.push(sub.endpoint);
        else this.log(`[push] delivery to ${new URL(sub.endpoint).hostname} failed: ${status ?? (error as Error).message}`);
      }
    }));
    if (gone.length) {
      this.state.subscriptions = this.state.subscriptions.filter(s => !gone.includes(s.endpoint));
      this.save();
    }
    return delivered;
  }
}

/** Service worker served next to the approval page (scope = the page's path). */
export const SERVICE_WORKER_JS = `
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('push', event => {
  let msg = {};
  try { msg = event.data ? event.data.json() : {}; } catch {}
  event.waitUntil((async () => {
    if (msg.type === 'close') {
      for (const n of await self.registration.getNotifications({ tag: msg.tag })) n.close();
      return;
    }
    await self.registration.showNotification(msg.title || 'KaiSign', {
      body: msg.body || 'A transaction is waiting for your approval.',
      tag: msg.tag || 'kaisign',
      renotify: true,
      requireInteraction: true,
      icon: 'icon-192.png',
      badge: 'icon-192.png',
      data: { url: msg.url || self.registration.scope }
    });
  })());
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || self.registration.scope;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of windows) {
      if (w.url.startsWith(self.registration.scope)) { await w.focus(); return; }
    }
    await self.clients.openWindow(url);
  })());
});
`;
