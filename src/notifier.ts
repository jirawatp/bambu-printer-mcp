import type { RawConfig } from './bambu-config.js';

export type EventKind = 'started' | 'finished' | 'failed' | 'error' | 'paused' | 'offline' | 'online' | 'confirmation';
export type Priority = 'low' | 'default' | 'high' | 'urgent';

export interface Notification {
  event: EventKind;
  printerId: string;
  title: string;
  message: string;
  priority: Priority;
  tags: string[];
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ ok: boolean }>;

const NTFY_PRIORITY: Readonly<Record<Priority, number>> = Object.freeze({ low: 2, default: 3, high: 4, urgent: 5 });

/**
 * Push notifications to the owner's phone through ntfy (https://ntfy.sh or a self-hosted server)
 * and/or a generic JSON webhook. Delivery is best effort with a short timeout; failures are
 * reported to the caller as `false` and never throw.
 */
export class Notifier {
  readonly #config: RawConfig['notify'];
  readonly #fetch: FetchLike;

  constructor(config: RawConfig['notify'], fetchImpl: FetchLike = (url, init) => fetch(url, init)) {
    this.#config = config;
    this.#fetch = fetchImpl;
  }

  get configured(): boolean {
    return this.#config.ntfy !== undefined || this.#config.webhook !== undefined;
  }

  /** Whether the owner asked to be told about this kind of event. Confirmation codes are always sent. */
  wants(event: EventKind): boolean {
    return event === 'confirmation' || this.#config.events.includes(event);
  }

  /** Returns true when at least one channel accepted the notification. */
  async send(notification: Notification): Promise<boolean> {
    const deliveries: Promise<boolean>[] = [];
    const { ntfy, webhook } = this.#config;
    if (ntfy !== undefined) {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (ntfy.token !== undefined) headers.authorization = `Bearer ${ntfy.token}`;
      deliveries.push(this.#post(ntfy.server.replace(/\/+$/, ''), headers, {
        topic: ntfy.topic,
        title: notification.title,
        message: notification.message,
        priority: NTFY_PRIORITY[notification.priority],
        tags: notification.tags,
      }));
    }
    if (webhook !== undefined) {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (webhook.bearerToken !== undefined) headers.authorization = `Bearer ${webhook.bearerToken}`;
      deliveries.push(this.#post(webhook.url, headers, { ...notification, at: new Date().toISOString() }));
    }
    const results = await Promise.all(deliveries);
    return results.some(Boolean);
  }

  async #post(url: string, headers: Record<string, string>, body: unknown): Promise<boolean> {
    try {
      const response = await this.#fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
      return response.ok;
    } catch {
      return false;
    }
  }
}
