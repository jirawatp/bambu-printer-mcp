import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { cameraKindFor } from './camera.js';
import type { CameraSourceKind } from './camera.js';
import { ServiceError } from './domain.js';
import { isPrivateIPv4Literal } from './lan-config.js';
import { readBoundedRegularFile } from './safe-file.js';

/**
 * Operator configuration for real printers. It lives in a local file the owner creates (never in
 * Git) because it holds printer access codes and tokens. The file must not be readable by other
 * users. Nothing here is accepted from an MCP client.
 */

export const CONFIG_ENV = 'BAMBU_MCP_CONFIG';
export const DEFAULT_CA_FILE = '/Applications/BambuStudio.app/Contents/Resources/cert/printer.cer';
const MAX_CONFIG_BYTES = 65_536;
const MAX_CA_BYTES = 16_384;

/** Model names accepted in the config. The LAN protocol is assumed common to all; none is hardware-verified here. */
export const KNOWN_MODELS = [
  'A1', 'A1-mini', 'P1P', 'P1S', 'P2S', 'X1', 'X1C', 'X1E', 'H2D', 'H2S', 'H2C', 'X2D', 'H3C', 'P3C',
] as const;

const id = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, 'lowercase letters, digits and dashes');
const absolutePath = z.string().min(2).max(1024).refine((value) => isAbsolute(value) && !value.includes('\0'), 'absolute path');

const printDefaults = z.strictObject({
  useAms: z.boolean().default(true),
  amsMapping: z.array(z.number().int().min(-1).max(255)).max(32).default([0]),
  bedLeveling: z.boolean().default(true),
  flowCalibration: z.boolean().default(false),
  vibrationCalibration: z.boolean().default(false),
  layerInspect: z.boolean().default(false),
  timelapse: z.boolean().default(false),
});

const printerSchema = z.strictObject({
  id,
  model: z.enum(KNOWN_MODELS),
  host: z.string().refine((value) => isPrivateIPv4Literal(value), 'private IPv4 address such as 192.168.1.50'),
  serial: z.string().regex(/^[0-9A-Z]{8,24}$/, 'printer serial (uppercase letters and digits)'),
  accessCode: z.string().regex(/^[\x21-\x7e]{4,64}$/).optional(),
  accessCodeEnv: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/).optional(),
  caFile: absolutePath.optional(),
  /** If set, a sliced file must declare this printer_model_id in Metadata/slice_info.config. */
  sliceModelId: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/).optional(),
  storage: z.strictObject({
    uploadDir: z.string().regex(/^\/[A-Za-z0-9_/-]{0,63}$/).default('/'),
    fileUrl: z.string().regex(/^[a-z]+:\/\/[^\s]*\{path\}[^\s]*$/).max(200).default('file:///sdcard/{path}'),
  }).default({ uploadDir: '/', fileUrl: 'file:///sdcard/{path}' }),
  printDefaults: printDefaults.default(printDefaults.parse({})),
  /**
   * Read-only camera viewing. `auto` uses the port-6000 JPEG stream on A1/P1 models and RTSPS
   * (port 322, decoded by ffmpeg) on the others. Neither is verified on P2S, P3C or H3C.
   */
  camera: z.strictObject({
    source: z.enum(['auto', 'jpeg', 'rtsps']).default('auto'),
    fps: z.number().int().min(1).max(15).default(2),
    width: z.number().int().min(320).max(1920).default(1280),
  }).optional(),
});

const commandSchema = z.strictObject({
  command: z.string().min(1).max(1024),
  args: z.array(z.string().max(1024)).max(64).default([]),
  timeoutSeconds: z.number().int().min(5).max(3_600).default(600),
});

const configSchema = z.strictObject({
  printers: z.array(printerSchema).min(1).max(16),
  workDir: z.string().min(1).max(1024).optional(),
  /**
   * How a print or resume is confirmed. `notification-code`: a one-time code is pushed to the
   * owner's phone and must be given back. `agent`: the calling agent's confirmation is enough.
   */
  confirmation: z.enum(['notification-code', 'agent']).default('notification-code'),
  notify: z.strictObject({
    ntfy: z.strictObject({
      server: z.string().url().max(300).startsWith('https://', 'https URL').default('https://ntfy.sh'),
      topic: z.string().regex(/^[A-Za-z0-9_-]{12,64}$/, 'unguessable topic of 12-64 letters, digits, _ or -'),
      token: z.string().min(1).max(256).optional(),
    }).optional(),
    webhook: z.strictObject({
      url: z.string().url().max(500).startsWith('https://', 'https URL'),
      bearerToken: z.string().min(1).max(512).optional(),
    }).optional(),
    events: z.array(z.enum(['started', 'finished', 'failed', 'error', 'paused', 'offline', 'online', 'confirmation'])).default(
      ['started', 'finished', 'failed', 'error', 'paused', 'offline', 'confirmation'],
    ),
    offlineAlertSeconds: z.number().int().min(30).max(3_600).default(120),
    language: z.enum(['en', 'th']).default('en'),
  }).default({ events: ['started', 'finished', 'failed', 'error', 'paused', 'offline', 'confirmation'], offlineAlertSeconds: 120, language: 'en' }),
  slicer: commandSchema.optional(),
  openscad: commandSchema.optional(),
  /** Needed by RTSPS cameras: an absolute path to ffmpeg, for example /opt/homebrew/bin/ffmpeg. */
  ffmpeg: commandSchema.optional(),
  http: z.strictObject({
    /** Loopback only: remote agents reach it through a TLS tunnel, never directly. */
    host: z.enum(['127.0.0.1', '::1', 'localhost']).default('127.0.0.1'),
    port: z.number().int().min(1).max(65_535).default(8787),
    token: z.string().regex(/^[A-Za-z0-9_-]{32,256}$/, 'at least 32 random letters, digits, _ or -').optional(),
    tokenEnv: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/).optional(),
  }).optional(),
});

export type RawConfig = z.infer<typeof configSchema>;
export type PrintDefaults = z.infer<typeof printDefaults>;
export type CommandConfig = z.infer<typeof commandSchema>;

export interface PrinterConfig {
  id: string;
  model: (typeof KNOWN_MODELS)[number];
  host: string;
  serial: string;
  accessCode: string;
  caPem: string;
  sliceModelId: string | null;
  uploadDir: string;
  fileUrl: string;
  printDefaults: PrintDefaults;
  camera: { source: CameraSourceKind; fps: number; width: number } | null;
}

export interface AppConfig {
  printers: PrinterConfig[];
  workDir: string;
  confirmation: 'notification-code' | 'agent';
  notify: RawConfig['notify'];
  slicer: CommandConfig | null;
  openscad: CommandConfig | null;
  ffmpeg: CommandConfig | null;
  http: { host: string; port: number; token: string } | null;
}

export interface ConfigIo {
  readFile(path: string, maxBytes: number): string;
  /** POSIX permission bits of the file, or null where they do not apply. */
  mode(path: string): number | null;
  env: Record<string, string | undefined>;
  home: string;
}

export const realConfigIo = (env: Record<string, string | undefined> = process.env): ConfigIo => ({
  readFile: (path, maxBytes) => readBoundedRegularFile(path, maxBytes),
  mode: (path) => (process.platform === 'win32' ? null : statSync(path).mode & 0o777),
  env,
  home: homedir(),
});

function invalid(message: string): ServiceError {
  return new ServiceError('LIVE_CONFIG_INVALID', message);
}

function expandHome(path: string, home: string): string {
  return path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path;
}

/** Load and validate the operator config. Messages name the problem, never a secret value. */
export function loadConfig(path: string, io: ConfigIo): AppConfig {
  if (!isAbsolute(path)) throw invalid(`${CONFIG_ENV} must be an absolute path.`);
  let mode: number | null;
  let text: string;
  try {
    mode = io.mode(path);
    text = io.readFile(path, MAX_CONFIG_BYTES);
  } catch {
    throw invalid('The printer config file could not be read.');
  }
  if (mode !== null && (mode & 0o077) !== 0) {
    throw invalid('The printer config file holds access codes; restrict it to your user (chmod 600).');
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw invalid('The printer config file is not valid JSON.');
  }
  const parsed = configSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw invalid(`Invalid printer config at ${issue.path.join('.') || '(root)'}: ${issue.message}`);
  }
  const raw = parsed.data;
  const ids = new Set<string>();
  const printers = raw.printers.map((printer, index) => {
    if (ids.has(printer.id)) throw invalid(`Duplicate printer id at printers.${index}.id.`);
    ids.add(printer.id);
    const accessCode = printer.accessCode ?? (printer.accessCodeEnv === undefined ? undefined : io.env[printer.accessCodeEnv]);
    if (accessCode === undefined || !/^[\x21-\x7e]{4,64}$/.test(accessCode)) {
      throw invalid(`printers.${index} needs accessCode or accessCodeEnv naming a set environment variable.`);
    }
    let caPem: string;
    try {
      caPem = io.readFile(printer.caFile ?? DEFAULT_CA_FILE, MAX_CA_BYTES);
    } catch {
      throw invalid(`printers.${index}.caFile could not be read (default is the Bambu Studio printer.cer).`);
    }
    if (!caPem.includes('-----BEGIN CERTIFICATE-----')) throw invalid(`printers.${index}.caFile is not a PEM certificate.`);
    const camera = printer.camera === undefined ? null : { source: cameraKindFor(printer.model, printer.camera.source), fps: printer.camera.fps, width: printer.camera.width };
    if (camera?.source === 'rtsps' && raw.ffmpeg === undefined) {
      throw invalid(`printers.${index}.camera uses RTSPS on this model, which needs "ffmpeg" (for example {"command": "/opt/homebrew/bin/ffmpeg"}).`);
    }
    return {
      id: printer.id,
      model: printer.model,
      host: printer.host,
      serial: printer.serial,
      accessCode,
      caPem,
      sliceModelId: printer.sliceModelId ?? null,
      uploadDir: printer.storage.uploadDir,
      fileUrl: printer.storage.fileUrl,
      printDefaults: printer.printDefaults,
      camera,
    } satisfies PrinterConfig;
  });
  let http: AppConfig['http'] = null;
  if (raw.http !== undefined) {
    const token = raw.http.token ?? (raw.http.tokenEnv === undefined ? undefined : io.env[raw.http.tokenEnv]);
    if (token === undefined || !/^[A-Za-z0-9_-]{32,256}$/.test(token)) {
      throw invalid('http needs token or tokenEnv with at least 32 random letters, digits, _ or -.');
    }
    http = { host: raw.http.host, port: raw.http.port, token };
  }
  if (raw.confirmation === 'notification-code' && raw.notify.ntfy === undefined && raw.notify.webhook === undefined) {
    throw invalid('confirmation "notification-code" needs notify.ntfy or notify.webhook to deliver the code.');
  }
  const workDir = expandHome(raw.workDir ?? '~/.bambu-printer-mcp', io.home);
  if (!isAbsolute(workDir)) throw invalid('workDir must be an absolute path or start with ~/.');
  return {
    printers,
    workDir,
    confirmation: raw.confirmation,
    notify: raw.notify,
    slicer: raw.slicer ?? null,
    openscad: raw.openscad ?? null,
    ffmpeg: raw.ffmpeg ?? null,
    http,
  };
}
