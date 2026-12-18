import { crc32, deflateRawSync } from 'node:zlib';
import type { AppConfig, PrinterConfig } from '../src/bambu-config.js';
import type { LinkSnapshot, PipeFactory, SendOutcome } from '../src/bambu-link.js';
import type { PrinterRequest } from '../src/bambu-commands.js';
import type { PrintState, PrintStatus } from '../src/bambu-status.js';
import type { TlsHandlers, TlsTarget } from '../src/lan-tls.js';
import type { ControlLink } from '../src/print-coordinator.js';

/** Synthetic values only: nothing here identifies a real printer, network or credential. */
export const P_SERIAL = '01P00C000000001';
export const P_HOST = '192.168.1.60';
export const P_CODE = 'synthetic-access-1';
export const P_CA = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n';
export const REPORT_TOPIC = `device/${P_SERIAL}/report`;
export const REQUEST_TOPIC = `device/${P_SERIAL}/request`;
export const HTTP_TOKEN = 'synthetic_http_token_0123456789_abcdef';

export const tick = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });

export async function ticks(count = 3): Promise<void> {
  for (let index = 0; index < count; index += 1) await tick();
}

/** A ZIP archive built independently of the production reader. */
export function makeZip(entries: { name: string; data: Buffer | string; deflate?: boolean }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const raw = Buffer.from(entry.data);
    const stored = entry.deflate === true ? deflateRawSync(raw) : raw;
    const name = Buffer.from(entry.name, 'utf8');
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(entry.deflate === true ? 8 : 0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(entry.deflate === true ? 8 : 0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(stored.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, stored);
    centrals.push(central, name);
    offset += local.length + name.length + stored.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

export const sliceInfo = (modelId = 'N7'): string =>
  `<?xml version="1.0"?><config><plate><metadata key="index" value="1"/><metadata key="printer_model_id" value="${modelId}"/><metadata key="nozzle_diameters" value="0.4"/></plate></config>`;

/** A sliced Bambu 3MF with the given plates. */
export function slicedArchive(plates: number[] = [1], modelId: string | null = 'N7'): Buffer {
  return makeZip([
    { name: '3D/3dmodel.model', data: '<model/>', deflate: true },
    ...plates.map((plate) => ({ name: `Metadata/plate_${plate}.gcode`, data: `; plate ${plate}\nG28\n`, deflate: true })),
    ...(modelId === null ? [] : [{ name: 'Metadata/slice_info.config', data: sliceInfo(modelId), deflate: true }]),
  ]);
}

export function printStatus(overrides: Partial<PrintStatus> = {}): PrintStatus {
  return {
    state: 'idle', rawState: 'IDLE', progressPercent: 0, remainingSeconds: 0, layer: 0, totalLayers: 0,
    bedC: 25, bedTargetC: 0, nozzleC: 25, nozzleTargetC: 0, chamberC: null, jobName: null, printError: null, hms: [],
    ...overrides,
  };
}

export function printerConfig(overrides: Partial<PrinterConfig> = {}): PrinterConfig {
  return {
    id: 'p3c', model: 'P3C', host: P_HOST, serial: P_SERIAL, accessCode: P_CODE, caPem: P_CA, sliceModelId: null,
    uploadDir: '/', fileUrl: 'file:///sdcard/{path}',
    printDefaults: { useAms: true, amsMapping: [0], bedLeveling: true, flowCalibration: false, vibrationCalibration: false, layerInspect: false, timelapse: false },
    camera: null,
    ...overrides,
  };
}

export function appConfig(workDir: string, overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    printers: [printerConfig()],
    workDir,
    confirmation: 'notification-code',
    notify: { ntfy: { server: 'https://ntfy.example.invalid', topic: 'synthetic_topic_123' }, events: ['started', 'finished', 'failed', 'error', 'paused', 'offline', 'confirmation'], offlineAlertSeconds: 120, language: 'en' },
    slicer: null,
    openscad: null,
    ffmpeg: null,
    http: null,
    ...overrides,
  };
}

/** A scriptable link for the coordinator and watcher. */
export class FakeLink implements ControlLink {
  readonly printerId: string;
  readonly sent: PrinterRequest[] = [];
  readonly listeners = new Set<(snapshot: LinkSnapshot) => void>();
  current: LinkSnapshot;
  refreshes = 0;
  onRefresh: (() => void) | null = null;
  reply: (request: PrinterRequest) => Promise<SendOutcome> = async () => ({ acked: true, result: 'success', reason: null });

  constructor(printerId = 'p3c', status: PrintStatus | null = printStatus(), connection: LinkSnapshot['connection'] = 'online') {
    this.printerId = printerId;
    this.current = { printerId, model: 'P3C', connection, lastFailure: null, status, ageMs: 1_000, fresh: connection === 'online' && status !== null };
  }

  snapshot(): LinkSnapshot {
    return structuredClone(this.current);
  }

  async refresh(): Promise<boolean> {
    this.refreshes += 1;
    this.onRefresh?.();
    return this.current.fresh;
  }

  send(request: PrinterRequest): Promise<SendOutcome> {
    this.sent.push(request);
    return this.reply(request);
  }

  onChange(listener: (snapshot: LinkSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Change the snapshot and notify listeners. */
  update(change: Partial<LinkSnapshot>): void {
    this.current = { ...this.current, ...change };
    for (const listener of [...this.listeners]) listener(this.snapshot());
  }

  setState(state: PrintState, extra: Partial<PrintStatus> = {}): void {
    this.update({ status: printStatus({ ...(this.current.status ?? {}), state, rawState: state.toUpperCase(), ...extra }) });
  }
}

/** A fake TLS pipe factory standing in for the printer's MQTT broker. */
export interface FakePipe {
  target: TlsTarget;
  handlers: TlsHandlers;
  written: Buffer[];
  destroyed: number;
  writeThrows: boolean;
}

export function pipeRecorder(): { factory: PipeFactory; pipes: FakePipe[]; throwNext: { value: boolean } } {
  const pipes: FakePipe[] = [];
  const throwNext = { value: false };
  const factory: PipeFactory = (target, handlers) => {
    if (throwNext.value) {
      throwNext.value = false;
      throw new Error('synthetic connect failure');
    }
    const pipe: FakePipe = { target, handlers, written: [], destroyed: 0, writeThrows: false };
    pipes.push(pipe);
    return {
      write: (bytes) => {
        if (pipe.writeThrows) throw new Error('synthetic write failure');
        pipe.written.push(Buffer.from(bytes));
      },
      destroy: () => { pipe.destroyed += 1; },
    };
  };
  return { factory, pipes, throwNext };
}

/** Decode the JSON payload of a client PUBLISH frame written by the link. */
export function publishedJson(frame: Buffer): Record<string, Record<string, unknown>> {
  let index = 1;
  while ((frame[index]! & 0x80) !== 0) index += 1;
  index += 1;
  const topicLength = frame.readUInt16BE(index);
  return JSON.parse(frame.subarray(index + 2 + topicLength).toString('utf8')) as Record<string, Record<string, unknown>>;
}

export function publishedTopic(frame: Buffer): string {
  let index = 1;
  while ((frame[index]! & 0x80) !== 0) index += 1;
  index += 1;
  const topicLength = frame.readUInt16BE(index);
  return frame.subarray(index + 2, index + 2 + topicLength).toString('utf8');
}

/** Manual clock and repeating-timer seam. */
export function manualTime(start = 1_000_000) {
  const state = { now: start, callbacks: [] as (() => void)[], cancelled: 0 };
  return {
    state,
    now: () => state.now,
    schedule: (callback: () => void) => {
      state.callbacks.push(callback);
      return () => { state.cancelled += 1; };
    },
    advance(ms: number): void {
      state.now += ms;
      for (const callback of [...state.callbacks]) callback();
    },
  };
}
