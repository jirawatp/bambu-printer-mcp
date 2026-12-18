import { randomBytes, randomInt } from 'node:crypto';
import { buildRequest } from './bambu-commands.js';
import type { PrinterRequest } from './bambu-commands.js';
import { mergeReport, normalizeReport, readReportMessage } from './bambu-status.js';
import type { PrintStatus, RetainedReport } from './bambu-status.js';
import { openTlsPipe } from './lan-tls.js';
import type { TlsHandlers, TlsPipe, TlsTarget } from './lan-tls.js';
import {
  MqttDecoder,
  classifyOutbound,
  encodeConnect,
  encodeDisconnect,
  encodePingReq,
  encodeSubscribe,
} from './mqtt-codec.js';
import type { MqttPacket } from './mqtt-codec.js';
import { classifyRequestPublish, encodeRequestPublish } from './mqtt-request.js';

export const MQTT_PORT = 8883;
export const MQTT_USERNAME = 'bblp';

/** One configured printer. The access code never leaves this process except in the MQTT CONNECT and FTPS login. */
export interface LinkPrinter {
  id: string;
  model: string;
  host: string;
  serial: string;
  accessCode: string;
  caPem: string;
}

export type PipeFactory = (target: TlsTarget, handlers: TlsHandlers) => TlsPipe;

export interface LinkTimings {
  connectTimeoutMs: number;
  subscribeTimeoutMs: number;
  keepAliveSeconds: number;
  tickMs: number;
  /** A status older than this is stale and is not used to admit a print. */
  staleAfterMs: number;
  /** Full-status refresh interval; partial reports arrive in between. */
  pushallIntervalMs: number;
  reconnectMinMs: number;
  reconnectMaxMs: number;
  maxPacketBytes: number;
  ackTimeoutMs: number;
}

export const DEFAULT_TIMINGS: Readonly<LinkTimings> = Object.freeze({
  connectTimeoutMs: 10_000,
  subscribeTimeoutMs: 10_000,
  keepAliveSeconds: 30,
  tickMs: 1_000,
  staleAfterMs: 360_000,
  pushallIntervalMs: 300_000,
  reconnectMinMs: 2_000,
  reconnectMaxMs: 60_000,
  maxPacketBytes: 1_048_576,
  ackTimeoutMs: 15_000,
});

/** `halted` follows an authentication or certificate failure: retrying would not help, so it stops. */
export type ConnectionState = 'stopped' | 'connecting' | 'online' | 'retrying' | 'halted';

export type LinkFailure =
  | 'connect'
  | 'tls-verify'
  | 'authentication'
  | 'connect-refused'
  | 'subscription'
  | 'protocol'
  | 'timeout'
  | 'peer-closed';

export const FAILURE_TEXT: Readonly<Record<LinkFailure, string>> = Object.freeze({
  connect: 'Could not open a connection to the printer.',
  'tls-verify': 'The printer certificate did not verify against the configured CA and serial. Not retrying.',
  authentication: 'The printer rejected the access code. Not retrying; check the access code (it changes when LAN mode is re-enabled).',
  'connect-refused': 'The printer refused the MQTT connection.',
  subscription: 'The printer refused the status subscription.',
  protocol: 'The printer sent data this server does not accept.',
  timeout: 'The printer stopped responding.',
  'peer-closed': 'The printer closed the connection.',
});

export interface LinkSnapshot {
  printerId: string;
  model: string;
  connection: ConnectionState;
  lastFailure: LinkFailure | null;
  status: PrintStatus | null;
  /** Milliseconds since the last status report, or null if none was ever received. */
  ageMs: number | null;
  /** Online and the last status report is recent enough to act on. */
  fresh: boolean;
}

export type SendOutcome =
  | { acked: true; result: string | null; reason: string | null }
  | { acked: false; why: 'timeout' | 'disconnected' };

export interface LinkOptions {
  printer: LinkPrinter;
  pipeFactory?: PipeFactory;
  timings?: Partial<LinkTimings>;
  now?: () => number;
  /** Repeating timer seam; returns a cancel function. */
  schedule?: (callback: () => void, intervalMs: number) => () => void;
}

export class LinkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LinkError';
  }
}

type Phase = 'idle' | 'tls' | 'auth' | 'subscribe' | 'online';

interface PendingAck {
  /** The command word the reply must carry; other clients on the LAN may reuse a sequence id. */
  command: string;
  resolve: (outcome: SendOutcome) => void;
  deadline: number;
}

interface Waiter {
  resolve: (received: boolean) => void;
  deadline: number;
}

function defaultSchedule(callback: () => void, intervalMs: number): () => void {
  const timer = setInterval(callback, intervalMs);
  timer.unref();
  return () => { clearInterval(timer); };
}

/**
 * A long-lived MQTT-over-TLS link to one Bambu Lab printer in LAN mode. It subscribes to the
 * printer's report topic, merges full and partial status reports, keeps the connection alive,
 * reconnects with bounded exponential backoff after transient failures, and can publish only the
 * requests built in bambu-commands.ts to the printer's own request topic.
 */
export class PrinterLink {
  readonly #printer: LinkPrinter;
  readonly #factory: PipeFactory;
  readonly #timings: LinkTimings;
  readonly #now: () => number;
  readonly #schedule: (callback: () => void, intervalMs: number) => () => void;
  readonly #reportTopic: string;
  readonly #requestTopic: string;
  readonly #listeners = new Set<(snapshot: LinkSnapshot) => void>();
  readonly #pending = new Map<string, PendingAck>();
  readonly #statusWaiters = new Set<Waiter>();
  #connection: ConnectionState = 'stopped';
  #lastFailure: LinkFailure | null = null;
  #phase: Phase = 'idle';
  #generation = 0;
  #pipe: TlsPipe | null = null;
  #decoder: MqttDecoder | null = null;
  #deadline: number | null = null;
  #lastInbound = 0;
  #lastPing = 0;
  #lastPushall = 0;
  #retryAt: number | null = null;
  #retryDelay: number;
  #cancelTimer: (() => void) | null = null;
  #report: RetainedReport = {};
  #status: PrintStatus | null = null;
  #reportAt: number | null = null;
  /**
   * Connection generation of the last report that carried the print state. A status from an
   * earlier connection is never fresh, even after a partial report (say, a temperature) is merged into it.
   */
  #reportGeneration = -1;
  #sequence = randomInt(1_000, 9_000);

  constructor(options: LinkOptions) {
    this.#printer = { ...options.printer };
    this.#factory = options.pipeFactory ?? ((target, handlers) => openTlsPipe(target, handlers));
    this.#timings = { ...DEFAULT_TIMINGS, ...options.timings };
    this.#now = options.now ?? Date.now;
    this.#schedule = options.schedule ?? defaultSchedule;
    this.#reportTopic = `device/${this.#printer.serial}/report`;
    this.#requestTopic = `device/${this.#printer.serial}/request`;
    this.#retryDelay = this.#timings.reconnectMinMs;
  }

  get printerId(): string { return this.#printer.id; }

  /** Start connecting; failures are retried in the background. Idempotent. */
  start(): void {
    if (this.#connection !== 'stopped') return;
    this.#cancelTimer = this.#schedule(() => { this.#tick(); }, this.#timings.tickMs);
    this.#connect();
  }

  /** Disconnect for good. Pending requests resolve as disconnected. */
  stop(): void {
    if (this.#connection === 'stopped') return;
    this.#cancelTimer?.();
    this.#cancelTimer = null;
    this.#closePipe(true);
    this.#retryAt = null;
    this.#setConnection('stopped');
  }

  snapshot(): LinkSnapshot {
    const ageMs = this.#reportAt === null ? null : Math.max(0, this.#now() - this.#reportAt);
    return {
      printerId: this.#printer.id,
      model: this.#printer.model,
      connection: this.#connection,
      lastFailure: this.#lastFailure,
      status: this.#status === null ? null : { ...this.#status, hms: this.#status.hms.map((entry) => ({ ...entry })) },
      ageMs,
      fresh: this.#connection === 'online' && this.#reportGeneration === this.#generation && ageMs !== null && ageMs <= this.#timings.staleAfterMs,
    };
  }

  /** Called after every status report and connection change. Returns an unsubscribe function. */
  onChange(listener: (snapshot: LinkSnapshot) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  /**
   * Publish one allowlisted request and wait for the printer's ack (matched by sequence id and command).
   * Throws LinkError when the link is not online.
   */
  send(request: PrinterRequest): Promise<SendOutcome> {
    if (this.#phase !== 'online' || this.#pipe === null) {
      return Promise.reject(new LinkError('The printer is not connected.'));
    }
    this.#sequence = (this.#sequence % 999_999) + 1;
    const sequenceId = String(this.#sequence);
    const payload = Buffer.from(JSON.stringify(buildRequest(request, sequenceId)), 'utf8');
    if (request.kind === 'pushall') this.#lastPushall = this.#now();
    return new Promise<SendOutcome>((resolve) => {
      this.#pending.set(sequenceId, { command: request.kind, resolve, deadline: this.#now() + this.#timings.ackTimeoutMs });
      if (!this.#writeFrame(encodeRequestPublish(this.#requestTopic, payload))) {
        this.#pending.delete(sequenceId);
        resolve({ acked: false, why: 'disconnected' });
      }
    });
  }

  /** Request a full status report and wait until any status report arrives (or the timeout passes). */
  refresh(timeoutMs = 5_000): Promise<boolean> {
    if (this.#phase !== 'online') return Promise.resolve(false);
    const received = new Promise<boolean>((resolve) => {
      this.#statusWaiters.add({ resolve, deadline: this.#now() + timeoutMs });
    });
    void this.send({ kind: 'pushall' }).catch(() => undefined);
    return received;
  }

  #emit(): void {
    const snapshot = this.snapshot();
    for (const listener of [...this.#listeners]) {
      try { listener(snapshot); } catch { /* a listener must not break the link */ }
    }
  }

  #setConnection(state: ConnectionState): void {
    if (this.#connection === state) return;
    this.#connection = state;
    this.#emit();
  }

  #connect(): void {
    this.#generation += 1;
    const generation = this.#generation;
    this.#phase = 'tls';
    this.#decoder = new MqttDecoder(this.#timings.maxPacketBytes);
    this.#deadline = this.#now() + this.#timings.connectTimeoutMs;
    this.#retryAt = null;
    this.#setConnection('connecting');
    // Handlers run in a microtask so a synchronous signal can never see a half-built connection.
    const guard = (action: () => void): void => {
      queueMicrotask(() => { if (generation === this.#generation && this.#phase !== 'idle') action(); });
    };
    try {
      this.#pipe = this.#factory(
        { host: this.#printer.host, port: MQTT_PORT, serverName: this.#printer.serial, caPem: this.#printer.caPem },
        {
          secure: () => { guard(() => { this.#onSecure(); }); },
          data: (chunk) => {
            const copy = Buffer.from(chunk);
            guard(() => { this.#onData(copy); });
          },
          closed: () => { guard(() => { this.#fail('peer-closed'); }); },
          failed: (kind) => { guard(() => { this.#fail(kind); }); },
        },
      );
    } catch {
      this.#pipe = null;
      this.#fail('connect');
    }
  }

  #writeFrame(bytes: Uint8Array): boolean {
    const permitted = classifyOutbound(bytes) !== null || classifyRequestPublish(bytes) === this.#requestTopic;
    if (!permitted || this.#pipe === null) return false;
    try {
      this.#pipe.write(bytes);
      return true;
    } catch {
      this.#fail('peer-closed');
      return false;
    }
  }

  #onSecure(): void {
    if (this.#phase !== 'tls') return;
    this.#phase = 'auth';
    const password = Buffer.from(this.#printer.accessCode, 'utf8');
    try {
      this.#writeFrame(encodeConnect({
        clientId: `bambu-mcp-${randomBytes(6).toString('hex')}`,
        username: MQTT_USERNAME,
        password,
        keepAliveSeconds: this.#timings.keepAliveSeconds,
      }));
    } finally {
      password.fill(0);
    }
  }

  #onData(chunk: Buffer): void {
    if (this.#decoder === null) return;
    this.#lastInbound = this.#now();
    let packets: MqttPacket[];
    try {
      packets = this.#decoder.push(chunk);
    } catch {
      this.#fail('protocol');
      return;
    }
    const generation = this.#generation;
    for (const packet of packets) {
      if (generation !== this.#generation || this.#phase === 'idle') return;
      this.#onPacket(packet);
    }
  }

  #onPacket(packet: MqttPacket): void {
    switch (packet.type) {
      case 'connack':
        if (this.#phase !== 'auth') return this.#fail('protocol');
        if (packet.returnCode === 4 || packet.returnCode === 5) return this.#fail('authentication');
        if (packet.returnCode !== 0) return this.#fail('connect-refused');
        this.#phase = 'subscribe';
        this.#deadline = this.#now() + this.#timings.subscribeTimeoutMs;
        this.#writeFrame(encodeSubscribe(1, this.#reportTopic));
        return;
      case 'suback':
        if (this.#phase !== 'subscribe' || packet.packetId !== 1) return this.#fail('protocol');
        if (packet.returnCode === 0x80) return this.#fail('subscription');
        if (packet.returnCode !== 0) return this.#fail('protocol');
        this.#phase = 'online';
        this.#deadline = null;
        this.#lastPing = this.#now();
        this.#lastFailure = null;
        this.#retryDelay = this.#timings.reconnectMinMs;
        this.#setConnection('online');
        void this.send({ kind: 'pushall' }).catch(() => undefined);
        return;
      case 'pingresp':
        if (this.#phase !== 'online') this.#fail('protocol');
        return;
      case 'publish':
        if (this.#phase !== 'online' || packet.topic !== this.#reportTopic) return this.#fail('protocol');
        // A retained message is a stored snapshot of unknown age; it is never treated as current.
        if (!packet.retain) this.#onReport(packet.payload);
        return;
    }
  }

  #onReport(payload: Buffer): void {
    const message = readReportMessage(payload, this.#timings.maxPacketBytes);
    if (message.kind === 'status') {
      this.#report = mergeReport(this.#report, message.print);
      this.#status = normalizeReport(this.#report);
      this.#reportAt = this.#now();
      if (typeof message.print.gcode_state === 'string') this.#reportGeneration = this.#generation;
      for (const waiter of [...this.#statusWaiters]) {
        this.#statusWaiters.delete(waiter);
        waiter.resolve(true);
      }
      this.#emit();
    } else if (message.kind === 'ack' && message.sequenceId !== null) {
      const pending = this.#pending.get(message.sequenceId);
      if (pending !== undefined && pending.command === message.command) {
        this.#pending.delete(message.sequenceId);
        pending.resolve({ acked: true, result: message.result, reason: message.reason });
      }
    }
  }

  #tick(): void {
    const now = this.#now();
    for (const [id, pending] of [...this.#pending]) {
      if (now >= pending.deadline) {
        this.#pending.delete(id);
        pending.resolve({ acked: false, why: 'timeout' });
      }
    }
    for (const waiter of [...this.#statusWaiters]) {
      if (now >= waiter.deadline) {
        this.#statusWaiters.delete(waiter);
        waiter.resolve(false);
      }
    }
    if (this.#connection === 'retrying' && this.#retryAt !== null && now >= this.#retryAt) {
      this.#connect();
      return;
    }
    if (this.#phase === 'idle') return;
    if (this.#deadline !== null && now >= this.#deadline) {
      this.#fail('timeout');
      return;
    }
    if (this.#phase !== 'online') return;
    const keepAliveMs = this.#timings.keepAliveSeconds * 1_000;
    if (now - this.#lastInbound >= keepAliveMs * 1.5) {
      this.#fail('timeout');
      return;
    }
    if (now - this.#lastPing >= keepAliveMs / 2) {
      this.#lastPing = now;
      this.#writeFrame(encodePingReq());
    }
    if (now - this.#lastPushall >= this.#timings.pushallIntervalMs) {
      void this.send({ kind: 'pushall' }).catch(() => undefined);
    }
  }

  #closePipe(graceful: boolean): void {
    const pipe = this.#pipe;
    const wasOnline = this.#phase === 'online';
    this.#pipe = null;
    this.#phase = 'idle';
    this.#decoder = null;
    this.#deadline = null;
    this.#generation += 1;
    if (pipe !== null) {
      if (graceful && wasOnline) {
        try { pipe.write(encodeDisconnect()); } catch { /* best effort */ }
      }
      try { pipe.destroy(); } catch { /* best effort */ }
    }
    for (const [id, pending] of [...this.#pending]) {
      this.#pending.delete(id);
      pending.resolve({ acked: false, why: 'disconnected' });
    }
    for (const waiter of [...this.#statusWaiters]) {
      this.#statusWaiters.delete(waiter);
      waiter.resolve(false);
    }
  }

  #fail(failure: LinkFailure): void {
    if (this.#connection === 'stopped' || this.#connection === 'halted') return;
    this.#closePipe(false);
    this.#lastFailure = failure;
    if (failure === 'authentication' || failure === 'tls-verify') {
      this.#retryAt = null;
      this.#setConnection('halted');
      return;
    }
    // Jitter avoids synchronized reconnect storms; the delay doubles up to the ceiling.
    const jitter = Math.floor(this.#retryDelay * 0.2 * Math.random());
    this.#retryAt = this.#now() + this.#retryDelay + jitter;
    this.#retryDelay = Math.min(this.#retryDelay * 2, this.#timings.reconnectMaxMs);
    if (this.#connection === 'retrying') this.#emit();
    else this.#setConnection('retrying');
  }
}
