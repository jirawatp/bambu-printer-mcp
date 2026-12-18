import { spawn as spawnProcess } from 'node:child_process';
import net from 'node:net';
import type { CommandConfig } from './bambu-config.js';
import { MQTT_USERNAME } from './bambu-link.js';
import type { PipeFactory } from './bambu-link.js';
import { openTlsPipe } from './lan-tls.js';
import { toolEnvironment } from './model-store.js';
import type { TlsPipe, TlsTarget } from './lan-tls.js';

/**
 * Read-only camera viewing for the owner, authorized 2026-12-18. Two printer camera protocols are
 * known from community documentation (neither is vendor-published):
 * - `jpeg`: A1/P1 series. TLS on port 6000, an 80-byte login, then length-prefixed JPEG frames.
 * - `rtsps`: X1/H2/X2D series (assumed for P2S, P3C and H3C). RTSP over TLS on port 322. Frames are
 *   decoded by the owner's ffmpeg, which reaches the printer only through a loopback proxy here that
 *   does the TLS with the same verification as MQTT (vendor CA, serial as host name).
 * Nothing here can change a camera setting or send anything else to the printer.
 */

export const JPEG_CAMERA_PORT = 6000;
export const RTSPS_CAMERA_PORT = 322;
export const MAX_FRAME_BYTES = 4 * 1024 * 1024;

export type CameraFailure = 'connect' | 'tls-verify' | 'protocol' | 'timeout' | 'ended' | 'unavailable';

export const CAMERA_FAILURE_TEXT: Readonly<Record<CameraFailure, string>> = Object.freeze({
  connect: 'Could not connect to the printer camera.',
  'tls-verify': 'The camera certificate did not verify against the configured CA and serial.',
  protocol: 'The camera sent data this server does not accept.',
  timeout: 'The camera stopped sending pictures (is LAN liveview on and the access code current?).',
  ended: 'The camera connection closed (check LAN liveview and the access code).',
  unavailable: 'The camera decoder (ffmpeg) could not be started; check the "ffmpeg" config.',
});

export interface CameraHandlers {
  frame(jpeg: Buffer): void;
  ended(reason: CameraFailure): void;
}

/** Starts one upstream camera connection; the returned stop() ends it. */
export type CameraSource = (handlers: CameraHandlers) => { stop(): void };

function isJpeg(frame: Buffer): boolean {
  return frame.length >= 4 && frame[0] === 0xff && frame[1] === 0xd8 && frame[frame.length - 2] === 0xff && frame[frame.length - 1] === 0xd9;
}

/** Login packet for the port-6000 stream: two fixed words, eight zero bytes, user and code padded to 32 bytes. */
export function jpegLoginPacket(accessCode: string): Buffer {
  const packet = Buffer.alloc(80);
  packet.writeUInt32LE(0x40, 0);
  packet.writeUInt32LE(0x3000, 4);
  packet.write(MQTT_USERNAME, 16, 32, 'ascii');
  packet.write(accessCode, 48, 32, 'ascii');
  return packet;
}

/** Splits the port-6000 stream: a 16-byte header whose first four bytes are the little-endian JPEG length. */
export class JpegFrameReader {
  #pending = Buffer.alloc(0);

  push(chunk: Uint8Array): Buffer[] {
    this.#pending = Buffer.concat([this.#pending, chunk]);
    const frames: Buffer[] = [];
    for (;;) {
      if (this.#pending.length < 16) return frames;
      const size = this.#pending.readUInt32LE(0);
      if (size < 4 || size > MAX_FRAME_BYTES) throw new RangeError('frame-size');
      if (this.#pending.length < 16 + size) return frames;
      const frame = Buffer.from(this.#pending.subarray(16, 16 + size));
      this.#pending = this.#pending.subarray(16 + size);
      if (!isJpeg(frame)) throw new RangeError('not-jpeg');
      frames.push(frame);
    }
  }
}

/** Splits concatenated JPEGs (ffmpeg `image2pipe` MJPEG output) at start/end markers. */
export class MjpegSplitter {
  #pending = Buffer.alloc(0);

  push(chunk: Uint8Array): Buffer[] {
    this.#pending = Buffer.concat([this.#pending, chunk]);
    const frames: Buffer[] = [];
    for (;;) {
      const start = this.#pending.indexOf(Buffer.from([0xff, 0xd8]));
      if (start < 0) {
        this.#pending = this.#pending.subarray(Math.max(0, this.#pending.length - 1));
        return frames;
      }
      const end = this.#pending.indexOf(Buffer.from([0xff, 0xd9]), start + 2);
      if (end < 0) {
        if (this.#pending.length - start > MAX_FRAME_BYTES) throw new RangeError('frame-size');
        this.#pending = this.#pending.subarray(start);
        return frames;
      }
      frames.push(Buffer.from(this.#pending.subarray(start, end + 2)));
      this.#pending = this.#pending.subarray(end + 2);
    }
  }
}

export interface CameraPrinter {
  host: string;
  serial: string;
  accessCode: string;
  caPem: string;
}

/** A1/P1 series JPEG stream over verified TLS. */
export function jpegCameraSource(printer: CameraPrinter, pipeFactory: PipeFactory = (target, handlers) => openTlsPipe(target, handlers)): CameraSource {
  return (handlers) => {
    let done = false;
    let pipe: TlsPipe | null = null;
    const reader = new JpegFrameReader();
    const finish = (reason: CameraFailure): void => {
      if (done) return;
      done = true;
      try { pipe?.destroy(); } catch { /* best effort */ }
      handlers.ended(reason);
    };
    try {
      pipe = pipeFactory({ host: printer.host, port: JPEG_CAMERA_PORT, serverName: printer.serial, caPem: printer.caPem }, {
        secure: () => {
          const login = jpegLoginPacket(printer.accessCode);
          try { pipe?.write(login); } catch { finish('connect'); } finally { login.fill(0); }
        },
        data: (chunk) => {
          if (done) return;
          let frames: Buffer[];
          try {
            frames = reader.push(chunk);
          } catch {
            finish('protocol');
            return;
          }
          for (const frame of frames) handlers.frame(frame);
        },
        closed: () => { finish('ended'); },
        failed: (kind) => { finish(kind === 'tls-verify' ? 'tls-verify' : 'connect'); },
      });
    } catch {
      queueMicrotask(() => { finish('connect'); });
    }
    return { stop: () => { done = true; try { pipe?.destroy(); } catch { /* best effort */ } } };
  };
}

export interface LoopbackProxy {
  port: number;
  /** Set when the TLS leg to the printer failed. */
  failure(): CameraFailure | null;
  close(): void;
}

export type ProxyStarter = (target: TlsTarget) => Promise<LoopbackProxy>;

/** The parts of net.Socket and net.Server the proxy uses; injectable so tests open no socket. */
export interface ProxySocket {
  write(chunk: Uint8Array): unknown;
  destroy(): unknown;
  on(event: 'data', listener: (chunk: Buffer) => void): unknown;
  on(event: 'close' | 'error', listener: () => void): unknown;
}

export interface ProxyServer {
  listen(port: number, host: string, callback: () => void): unknown;
  address(): unknown;
  close(): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
}

export interface ProxyDeps {
  createServer: (onConnection: (socket: ProxySocket) => void) => ProxyServer;
  openPipe: PipeFactory;
}

const realProxyDeps: ProxyDeps = {
  createServer: (onConnection) => net.createServer((socket) => { onConnection(socket); }),
  openPipe: (target, handlers) => openTlsPipe(target, handlers),
};

/**
 * A one-connection TCP listener on 127.0.0.1 whose single accepted client is joined to a verified
 * TLS connection to the printer. ffmpeg talks plain RTSP to it; the TLS verification stays here.
 */
export function startLoopbackProxy(target: TlsTarget, deps: ProxyDeps = realProxyDeps): Promise<LoopbackProxy> {
  return new Promise((resolve, reject) => {
    let failure: CameraFailure | null = null;
    let accepted = false;
    const sockets = new Set<ProxySocket>();
    let pipe: TlsPipe | null = null;
    const server = deps.createServer((socket) => {
      sockets.add(socket);
      if (accepted) {
        socket.destroy();
        return;
      }
      accepted = true;
      server.close();
      // ffmpeg's bytes wait here until the printer's certificate has been verified.
      let secured = false;
      let held: Buffer[] = [];
      let heldBytes = 0;
      try {
        pipe = deps.openPipe(target, {
          secure: () => {
            secured = true;
            const queued = held;
            held = [];
            for (const chunk of queued) { try { pipe?.write(chunk); } catch { socket.destroy(); return; } }
          },
          data: (chunk) => { socket.write(chunk); },
          closed: () => { socket.destroy(); },
          failed: (kind) => { failure = kind === 'tls-verify' ? 'tls-verify' : 'connect'; socket.destroy(); },
        });
      } catch {
        failure = 'connect';
        socket.destroy();
        return;
      }
      socket.on('data', (chunk) => {
        if (!secured) {
          heldBytes += chunk.length;
          if (heldBytes > 65_536) socket.destroy();
          else held.push(Buffer.from(chunk));
          return;
        }
        try { pipe?.write(chunk); } catch { socket.destroy(); }
      });
      socket.on('close', () => { try { pipe?.destroy(); } catch { /* best effort */ } });
      socket.on('error', () => { socket.destroy(); });
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null && 'port' in address && typeof address.port === 'number' ? address.port : 0;
      resolve({
        port,
        failure: () => failure,
        close: () => {
          server.close();
          for (const socket of sockets) socket.destroy();
          try { pipe?.destroy(); } catch { /* best effort */ }
        },
      });
    });
  });
}

/** The parts of a child process the RTSPS source uses; injectable for offline tests. */
export interface ChildLike {
  stdout: { on(event: 'data', listener: (chunk: Buffer) => void): unknown } | null;
  once(event: 'exit', listener: () => void): unknown;
  once(event: 'error', listener: () => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

export type Spawner = (command: string, args: string[]) => ChildLike;

/** ffmpeg runs without a shell and without the server's secrets in its environment. */
const realSpawner: Spawner = (command, args) => spawnProcess(command, args, { stdio: ['ignore', 'pipe', 'ignore'], env: toolEnvironment(process.env), windowsHide: true });

export interface RtspsOptions {
  ffmpeg: CommandConfig;
  fps: number;
  width: number;
}

/** The ffmpeg arguments: read RTSP over TCP from the loopback proxy, write MJPEG frames to stdout. */
export function ffmpegArgs(options: RtspsOptions, url: string): string[] {
  return [
    ...options.ffmpeg.args,
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-rtsp_transport', 'tcp', '-i', url,
    '-an', '-vf', `fps=${options.fps},scale='min(${options.width},iw)':-2`,
    '-q:v', '7', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1',
  ];
}

/**
 * X1/H2/X2D series RTSPS stream. The access code reaches ffmpeg in its input URL, so other users of
 * the same computer may see it in the process list while a stream runs.
 */
export function rtspsCameraSource(printer: CameraPrinter, options: RtspsOptions, deps: { startProxy?: ProxyStarter; spawn?: Spawner } = {}): CameraSource {
  const startProxy = deps.startProxy ?? ((target: TlsTarget) => startLoopbackProxy(target));
  const spawn = deps.spawn ?? realSpawner;
  return (handlers) => {
    let done = false;
    let child: ChildLike | null = null;
    let proxy: LoopbackProxy | null = null;
    const splitter = new MjpegSplitter();
    const finish = (reason: CameraFailure): void => {
      if (done) return;
      done = true;
      try { child?.kill('SIGTERM'); } catch { /* best effort */ }
      proxy?.close();
      handlers.ended(proxy?.failure() ?? reason);
    };
    startProxy({ host: printer.host, port: RTSPS_CAMERA_PORT, serverName: printer.serial, caPem: printer.caPem }).then((started) => {
      proxy = started;
      if (done) {
        started.close();
        return;
      }
      const url = `rtsp://${MQTT_USERNAME}:${encodeURIComponent(printer.accessCode)}@127.0.0.1:${started.port}/streaming/live/1`;
      try {
        child = spawn(options.ffmpeg.command, ffmpegArgs(options, url));
      } catch {
        finish('unavailable');
        return;
      }
      child.once('error', () => { finish('unavailable'); });
      child.once('exit', () => { finish('ended'); });
      child.stdout?.on('data', (chunk) => {
        if (done) return;
        let frames: Buffer[];
        try {
          frames = splitter.push(chunk);
        } catch {
          finish('protocol');
          return;
        }
        for (const frame of frames) handlers.frame(frame);
      });
    }, () => { finish('connect'); });
    return {
      stop: () => {
        done = true;
        try { child?.kill('SIGTERM'); } catch { /* best effort */ }
        proxy?.close();
      },
    };
  };
}

export interface CameraFrame {
  jpeg: Buffer;
  capturedAt: string;
}

/** What the MCP tool and the HTTP routes use of a camera (a CameraHub). */
export interface CameraViewer {
  subscribe(listener: (frame: Buffer) => void): () => void;
  snapshot(timeoutMs?: number): Promise<CameraFrame>;
}

export interface CameraStatus {
  running: boolean;
  viewers: number;
  lastFrameAt: string | null;
  problem: string | null;
}

export class CameraError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CameraError';
  }
}

interface SnapshotWaiter {
  resolve: (frame: CameraFrame) => void;
  reject: (error: CameraError) => void;
  deadline: number;
}

export interface HubOptions {
  now?: () => number;
  schedule?: (callback: () => void, intervalMs: number) => () => void;
  /** Stop the upstream connection after this long with no viewer or snapshot request. */
  idleMs?: number;
  /** Give up when no frame arrives for this long. */
  frameTimeoutMs?: number;
  /** Wait at least this long before reconnecting after a failure. */
  retryMs?: number;
  /** A frame younger than this answers a snapshot at once. */
  snapshotMaxAgeMs?: number;
  maxViewers?: number;
}

function defaultSchedule(callback: () => void, intervalMs: number): () => void {
  const timer = setInterval(callback, intervalMs);
  timer.unref();
  return () => { clearInterval(timer); };
}

/**
 * One printer camera shared by all viewers and snapshot requests: a single upstream connection
 * that starts on demand, fans frames out, and stops when nobody is watching. Printers accept few
 * camera clients, so there is never more than one per printer.
 */
export class CameraHub {
  readonly printerId: string;
  readonly #source: CameraSource;
  readonly #now: () => number;
  readonly #cancelTimer: () => void;
  readonly #idleMs: number;
  readonly #frameTimeoutMs: number;
  readonly #retryMs: number;
  readonly #snapshotMaxAgeMs: number;
  readonly #maxViewers: number;
  readonly #viewers = new Set<(frame: Buffer) => void>();
  readonly #waiters = new Set<SnapshotWaiter>();
  #upstream: { stop(): void } | null = null;
  #generation = 0;
  #startedAt = 0;
  #lastDemand = 0;
  #latest: { jpeg: Buffer; at: number } | null = null;
  #failure: CameraFailure | null = null;
  #failedAt: number | null = null;
  #closed = false;

  constructor(printerId: string, source: CameraSource, options: HubOptions = {}) {
    this.printerId = printerId;
    this.#source = source;
    this.#now = options.now ?? Date.now;
    this.#idleMs = options.idleMs ?? 20_000;
    this.#frameTimeoutMs = options.frameTimeoutMs ?? 15_000;
    this.#retryMs = options.retryMs ?? 5_000;
    this.#snapshotMaxAgeMs = options.snapshotMaxAgeMs ?? 3_000;
    this.#maxViewers = options.maxViewers ?? 4;
    this.#cancelTimer = (options.schedule ?? defaultSchedule)(() => { this.#tick(); }, 1_000);
  }

  status(): CameraStatus {
    return {
      running: this.#upstream !== null,
      viewers: this.#viewers.size,
      lastFrameAt: this.#latest === null ? null : new Date(this.#latest.at).toISOString(),
      problem: this.#failure === null ? null : CAMERA_FAILURE_TEXT[this.#failure],
    };
  }

  /** Receive every new frame until the returned function is called. Throws when the viewer limit is reached. */
  subscribe(listener: (frame: Buffer) => void): () => void {
    if (this.#closed) throw new CameraError('The camera is closed.');
    if (this.#viewers.size >= this.#maxViewers) throw new CameraError('Too many camera viewers; close another one first.');
    this.#viewers.add(listener);
    this.#demand(true);
    if (this.#latest !== null && this.#now() - this.#latest.at <= this.#snapshotMaxAgeMs) {
      try { listener(this.#latest.jpeg); } catch { /* a viewer must not break the hub */ }
    }
    return () => {
      this.#viewers.delete(listener);
      this.#lastDemand = this.#now();
    };
  }

  /** A recent frame, or the next one, within `timeoutMs`. */
  snapshot(timeoutMs = 12_000): Promise<CameraFrame> {
    if (this.#closed) return Promise.reject(new CameraError('The camera is closed.'));
    const now = this.#now();
    if (this.#latest !== null && now - this.#latest.at <= this.#snapshotMaxAgeMs) {
      this.#lastDemand = now;
      return Promise.resolve({ jpeg: this.#latest.jpeg, capturedAt: new Date(this.#latest.at).toISOString() });
    }
    return new Promise<CameraFrame>((resolve, reject) => {
      this.#waiters.add({ resolve, reject, deadline: now + timeoutMs });
      this.#demand(true);
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#cancelTimer();
    this.#stopUpstream();
    this.#viewers.clear();
    this.#rejectWaiters('The camera is closed.');
  }

  #demand(explicit: boolean): void {
    this.#lastDemand = this.#now();
    if (this.#upstream !== null || this.#closed) return;
    // After a failure, an explicit request may retry once the retry interval has passed.
    if (this.#failedAt !== null && this.#now() - this.#failedAt < this.#retryMs) {
      if (explicit && this.#waiters.size > 0 && this.#viewers.size === 0 && this.#failure !== null) {
        this.#rejectWaiters(CAMERA_FAILURE_TEXT[this.#failure]);
      }
      return;
    }
    this.#start();
  }

  #start(): void {
    this.#generation += 1;
    const generation = this.#generation;
    this.#startedAt = this.#now();
    const guard = (action: () => void): void => { if (generation === this.#generation && !this.#closed) action(); };
    const handle = this.#source({
      frame: (jpeg) => { guard(() => { this.#onFrame(jpeg); }); },
      ended: (reason) => { guard(() => { this.#onEnded(reason); }); },
    });
    if (generation === this.#generation) {
      this.#upstream = handle;
    } else {
      // It already ended inside the call.
      try { handle.stop(); } catch { /* best effort */ }
    }
  }

  #onFrame(jpeg: Buffer): void {
    this.#latest = { jpeg, at: this.#now() };
    this.#failure = null;
    this.#failedAt = null;
    const frame: CameraFrame = { jpeg, capturedAt: new Date(this.#latest.at).toISOString() };
    for (const waiter of [...this.#waiters]) {
      this.#waiters.delete(waiter);
      waiter.resolve(frame);
    }
    for (const viewer of [...this.#viewers]) {
      try { viewer(jpeg); } catch { /* a viewer must not break the hub */ }
    }
  }

  #onEnded(reason: CameraFailure): void {
    this.#stopUpstream();
    this.#failure = reason;
    this.#failedAt = this.#now();
    this.#rejectWaiters(CAMERA_FAILURE_TEXT[reason]);
  }

  #stopUpstream(): void {
    const upstream = this.#upstream;
    this.#upstream = null;
    this.#generation += 1;
    try { upstream?.stop(); } catch { /* best effort */ }
  }

  #rejectWaiters(message: string): void {
    for (const waiter of [...this.#waiters]) {
      this.#waiters.delete(waiter);
      waiter.reject(new CameraError(message));
    }
  }

  #tick(): void {
    const now = this.#now();
    for (const waiter of [...this.#waiters]) {
      if (now >= waiter.deadline) {
        this.#waiters.delete(waiter);
        waiter.reject(new CameraError('No picture arrived in time.'));
      }
    }
    if (this.#upstream !== null) {
      const lastFrame = this.#latest !== null && this.#latest.at >= this.#startedAt ? this.#latest.at : this.#startedAt;
      if (now - lastFrame >= this.#frameTimeoutMs) {
        this.#onEnded('timeout');
        return;
      }
      if (this.#viewers.size === 0 && this.#waiters.size === 0 && now - this.#lastDemand >= this.#idleMs) this.#stopUpstream();
      return;
    }
    // Viewers keep watching through a failure: reconnect once the retry interval has passed.
    if (this.#viewers.size > 0 && (this.#failedAt === null || now - this.#failedAt >= this.#retryMs)) this.#start();
  }
}

export type CameraSourceKind = 'jpeg' | 'rtsps';

const JPEG_MODELS: ReadonlySet<string> = new Set(['A1', 'A1-mini', 'P1P', 'P1S']);

/** `auto` picks the protocol documented for the model's series; P2S, P3C and H3C are assumed to use RTSPS. */
export function cameraKindFor(model: string, configured: 'auto' | CameraSourceKind): CameraSourceKind {
  if (configured !== 'auto') return configured;
  return JPEG_MODELS.has(model) ? 'jpeg' : 'rtsps';
}
