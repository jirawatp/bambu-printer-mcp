/**
 * Merge and normalize Bambu LAN `report` messages for the control link.
 *
 * Field names follow community documentation and the public BambuStudio parser. They are not a
 * vendor-published contract, and each printer model or firmware may differ, so every value is
 * optional and an unknown or invalid value stays null.
 *
 * Bambu printers send full `push_status` reports (after `pushall`) and partial ones that carry only
 * changed keys. Partial reports are merged key by key into the last known values, so a report that
 * omits a field never erases it. Only a fixed whitelist of keys is retained: job/file names are
 * kept for notifications, but network data, AMS details, identifiers and anything else are dropped.
 */

export type PrintState = 'idle' | 'preparing' | 'printing' | 'paused' | 'finished' | 'failed' | 'unknown';

const STATE_MAP: Readonly<Record<string, PrintState>> = Object.freeze({
  IDLE: 'idle',
  INIT: 'idle',
  OFFLINE: 'unknown',
  PREPARE: 'preparing',
  SLICING: 'preparing',
  RUNNING: 'printing',
  PAUSE: 'paused',
  FINISH: 'finished',
  FAILED: 'failed',
});

/** Top-level `print` keys retained from reports. */
const RETAINED_KEYS = [
  'gcode_state', 'mc_percent', 'mc_remaining_time', 'layer_num', 'total_layer_num',
  'bed_temper', 'bed_target_temper', 'nozzle_temper', 'nozzle_target_temper', 'chamber_temper',
  'subtask_name', 'print_error', 'hms',
] as const;

export type RetainedReport = Partial<Record<(typeof RETAINED_KEYS)[number] | 'device_bed_temp', unknown>>;

export interface HmsEntry {
  /** Formatted as Bambu's wiki shows it, for example 0300_0100_0001_0007. */
  code: string;
  severity: 'fatal' | 'serious' | 'common' | 'info' | 'unknown';
}

export interface PrintStatus {
  state: PrintState;
  /** The printer's own gcode_state word, for states this server does not map. */
  rawState: string | null;
  progressPercent: number | null;
  remainingSeconds: number | null;
  layer: number | null;
  totalLayers: number | null;
  bedC: number | null;
  bedTargetC: number | null;
  /** Reported `nozzle_temper`. On multi-nozzle or tool-changer printers the nozzle it refers to is unverified. */
  nozzleC: number | null;
  nozzleTargetC: number | null;
  chamberC: number | null;
  jobName: string | null;
  /** Non-zero means the printer reports an error; formatted like 0300_4000. */
  printError: string | null;
  hms: HmsEntry[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Merge one `print` object (full or partial) into the retained report. Returns a new object. */
export function mergeReport(previous: RetainedReport, print: Record<string, unknown>): RetainedReport {
  const next: RetainedReport = { ...previous };
  for (const key of RETAINED_KEYS) {
    if (Object.hasOwn(print, key)) next[key] = print[key];
  }
  const device = print.device;
  if (isRecord(device) && Object.hasOwn(device, 'bed_temp')) next.device_bed_temp = device.bed_temp;
  return next;
}

function number(value: unknown, min: number, max: number): number | null {
  const parsed = typeof value === 'number'
    ? value
    : typeof value === 'string' && /^-?\d{1,9}(\.\d{1,4})?$/.test(value) ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= min && parsed <= max ? Math.round(parsed * 10) / 10 : null;
}

function integer(value: unknown, min: number, max: number): number | null {
  const parsed = number(value, min, max);
  return parsed !== null && Number.isInteger(parsed) ? parsed : null;
}

function hex16(value: number): string {
  return value.toString(16).toUpperCase().padStart(4, '0');
}

function printError(value: unknown): string | null {
  const code = integer(value, 0, 0xffff_ffff);
  if (code === null || code === 0) return null;
  return `${hex16(Math.floor(code / 0x1_0000))}_${hex16(code % 0x1_0000)}`;
}

const HMS_SEVERITY: Readonly<Record<number, HmsEntry['severity']>> = Object.freeze({ 1: 'fatal', 2: 'serious', 3: 'common', 4: 'info' });

function hmsEntries(value: unknown): HmsEntry[] {
  if (!Array.isArray(value)) return [];
  const entries: HmsEntry[] = [];
  for (const item of value.slice(0, 32)) {
    if (!isRecord(item)) continue;
    const attr = integer(item.attr, 0, 0xffff_ffff);
    const code = integer(item.code, 0, 0xffff_ffff);
    if (attr === null || code === null) continue;
    const codeHigh = Math.floor(code / 0x1_0000);
    entries.push({
      code: `${hex16(Math.floor(attr / 0x1_0000))}_${hex16(attr % 0x1_0000)}_${hex16(codeHigh)}_${hex16(code % 0x1_0000)}`,
      severity: HMS_SEVERITY[codeHigh] ?? 'unknown',
    });
  }
  return entries;
}

function jobName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  // Control characters are removed so a name cannot break notification or log formatting.
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120);
  return cleaned.length > 0 ? cleaned : null;
}

function bedCurrent(report: RetainedReport): number | null {
  if (report.device_bed_temp !== undefined) {
    // Newer firmware packs current temperature in the low 16 bits and target in the high 16.
    const packed = integer(report.device_bed_temp, 0, 0xffff_ffff);
    if (packed !== null) {
      const current = packed % 0x1_0000;
      if (current <= 150) return current;
    }
  }
  return number(report.bed_temper, 0, 150);
}

export function normalizeReport(report: RetainedReport): PrintStatus {
  const raw = typeof report.gcode_state === 'string' ? report.gcode_state.slice(0, 32) : null;
  const minutes = integer(report.mc_remaining_time, 0, 525_600);
  return {
    state: raw !== null && Object.hasOwn(STATE_MAP, raw) ? STATE_MAP[raw]! : 'unknown',
    rawState: raw,
    progressPercent: integer(report.mc_percent, 0, 100),
    remainingSeconds: minutes === null ? null : minutes * 60,
    layer: integer(report.layer_num, 0, 1_000_000),
    totalLayers: integer(report.total_layer_num, 0, 1_000_000),
    bedC: bedCurrent(report),
    bedTargetC: number(report.bed_target_temper, 0, 150),
    nozzleC: number(report.nozzle_temper, 0, 400),
    nozzleTargetC: number(report.nozzle_target_temper, 0, 400),
    chamberC: number(report.chamber_temper, -20, 100),
    jobName: jobName(report.subtask_name),
    printError: printError(report.print_error),
    hms: hmsEntries(report.hms),
  };
}

export type ReportMessage =
  | { kind: 'status'; print: Record<string, unknown> }
  | { kind: 'ack'; command: string; sequenceId: string | null; result: string | null; reason: string | null }
  | { kind: 'ignored' };

function shortText(value: unknown, max: number): string | null {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, max) : null;
}

/** Classify one report payload. Malformed input is ignored, never echoed. */
export function readReportMessage(payload: Uint8Array, maxBytes = 262_144): ReportMessage {
  if (payload.length > maxBytes) return { kind: 'ignored' };
  let root: unknown;
  try {
    root = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload));
  } catch {
    return { kind: 'ignored' };
  }
  if (!isRecord(root) || !isRecord(root.print)) return { kind: 'ignored' };
  const print = root.print;
  if (print.command === 'push_status') return { kind: 'status', print };
  if (typeof print.command !== 'string') return { kind: 'ignored' };
  return {
    kind: 'ack',
    command: print.command.slice(0, 40),
    sequenceId: shortText(print.sequence_id, 40),
    result: shortText(print.result, 40),
    reason: shortText(print.reason, 200),
  };
}
