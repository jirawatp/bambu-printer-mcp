import { randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import type { PrintDefaults, PrinterConfig } from './bambu-config.js';
import type { PrinterRequest, ProjectFileJob } from './bambu-commands.js';
import { uploadToPrinter } from './bambu-ftps.js';
import type { FtpClientFactory } from './bambu-ftps.js';
import { FAILURE_TEXT, LinkError } from './bambu-link.js';
import type { LinkSnapshot, SendOutcome } from './bambu-link.js';
import type { PrintState } from './bambu-status.js';
import { ServiceError } from './domain.js';
import type { ModelStore } from './model-store.js';
import type { Notifier } from './notifier.js';

/** The surface of a printer link the coordinator needs. */
export interface ControlLink {
  snapshot(): LinkSnapshot;
  refresh(timeoutMs?: number): Promise<boolean>;
  send(request: PrinterRequest): Promise<SendOutcome>;
  onChange(listener: (snapshot: LinkSnapshot) => void): () => void;
}

export interface ManagedPrinter {
  config: PrinterConfig;
  link: ControlLink;
}

export type Uploader = (printer: PrinterConfig, localPath: string, remoteName: string) => Promise<string>;

export interface PrintOptionsInput {
  plate?: number | undefined;
  useAms?: boolean | undefined;
  amsMapping?: number[] | undefined;
  bedLeveling?: boolean | undefined;
  timelapse?: boolean | undefined;
}

interface PlanOptions {
  plate: number;
  useAms: boolean;
  amsMapping: number[];
  bedLeveling: boolean;
  timelapse: boolean;
  flowCalibration: boolean;
  vibrationCalibration: boolean;
  layerInspect: boolean;
}

interface Plan {
  planId: string;
  action: 'print' | 'resume';
  printerId: string;
  modelId: string | null;
  options: PlanOptions;
  expiresAt: number;
  code: string | null;
  attempts: number;
}

export interface PlanView {
  planId: string;
  action: 'print' | 'resume';
  printerId: string;
  printerModel: string;
  modelId: string | null;
  jobName: string | null;
  plate: number | null;
  useAms: boolean | null;
  amsMapping: number[] | null;
  expiresAt: string;
  confirmation: 'code-sent-to-owner' | 'agent';
  instructions: string;
  warnings: string[];
}

export interface ActionResult {
  printerId: string;
  action: string;
  /** `failed`: the printer took the command, then reported the print as failed. */
  outcome: 'accepted' | 'rejected' | 'no-ack' | 'failed';
  printerReply: string | null;
  state: PrintState | null;
  message: string;
}

const PLAN_TTL_MS = 300_000;
const MAX_ATTEMPTS = 5;
/** Wrong codes across all plans within WRONG_CODE_WINDOW_MS before confirmation locks for that long. */
const MAX_WRONG_CODES = 10;
const WRONG_CODE_WINDOW_MS = 3_600_000;
/** Plans that may be prepared (and codes pushed to the owner) within PREPARE_WINDOW_MS. */
const MAX_PREPARES = 10;
const PREPARE_WINDOW_MS = 600_000;
const PRINTABLE: ReadonlySet<PrintState> = new Set<PrintState>(['idle', 'finished', 'failed']);
/** Known states with no print to pause or stop. Anything else, including unknown, gets the command. */
const INACTIVE: ReadonlySet<PrintState> = new Set<PrintState>(['idle', 'finished', 'failed']);

/** The name the sliced file gets on the printer (model names start with a letter or digit); the id keeps names unique. */
export function remoteFileName(model: { id: string; name: string }): string {
  return `${model.name}-${model.id.slice(0, 8)}.gcode.3mf`;
}

export interface CoordinatorOptions {
  printers: ManagedPrinter[];
  models: ModelStore;
  notifier: Notifier | null;
  confirmation: 'notification-code' | 'agent';
  language?: 'en' | 'th';
  uploader?: Uploader;
  ftpFactory?: FtpClientFactory;
  now?: () => number;
  code?: () => string;
  startWaitMs?: number;
  /**
   * Called with true just before a stop is sent, so the watcher can report it as stopped rather
   * than failed, and with false when the printer refused the stop or it could not be sent.
   */
  onOwnerStop?: (printerId: string, requested: boolean) => void;
}

function notConnected(snapshot: LinkSnapshot): ServiceError {
  const reason = snapshot.lastFailure === null ? 'It is still connecting.' : FAILURE_TEXT[snapshot.lastFailure];
  return new ServiceError('LIVE_UNAVAILABLE', `Printer ${snapshot.printerId} is not connected (${snapshot.connection}). ${reason}`);
}

/**
 * Print control with two locks: a plan that binds printer, model, plate and options and expires
 * after five minutes, and (by default) a one-time code pushed to the owner's phone that must be
 * handed back. The calling agent alone therefore cannot start a print or resume a paused one.
 * Pause and stop take effect at once because they make the printer safer, not less safe.
 */
export class PrintCoordinator {
  readonly #printers = new Map<string, ManagedPrinter>();
  readonly #models: ModelStore;
  readonly #notifier: Notifier | null;
  readonly #confirmation: 'notification-code' | 'agent';
  readonly #language: 'en' | 'th';
  readonly #upload: Uploader;
  readonly #now: () => number;
  readonly #code: () => string;
  readonly #startWaitMs: number;
  readonly #onOwnerStop: (printerId: string, requested: boolean) => void;
  readonly #plans = new Map<string, Plan>();
  /** Printers with a print or resume being sent; one at a time per printer. */
  readonly #busy = new Set<string>();
  #wrongCodes: number[] = [];
  #prepares: number[] = [];
  #lockedUntil = 0;

  constructor(options: CoordinatorOptions) {
    for (const printer of options.printers) this.#printers.set(printer.config.id, printer);
    this.#models = options.models;
    this.#notifier = options.notifier;
    this.#confirmation = options.confirmation;
    this.#language = options.language ?? 'en';
    this.#upload = options.uploader ?? ((printer, localPath, remoteName) => uploadToPrinter(
      { host: printer.host, serial: printer.serial, accessCode: printer.accessCode, caPem: printer.caPem },
      localPath, printer.uploadDir, remoteName, options.ftpFactory,
    ));
    this.#now = options.now ?? Date.now;
    this.#code = options.code ?? (() => String(randomInt(0, 1_000_000)).padStart(6, '0'));
    this.#startWaitMs = options.startWaitMs ?? 30_000;
    this.#onOwnerStop = options.onOwnerStop ?? (() => undefined);
    if (this.#confirmation === 'notification-code' && (this.#notifier === null || !this.#notifier.configured)) {
      throw new ServiceError('LIVE_CONFIG_INVALID', 'Code confirmation needs a configured notifier.');
    }
  }

  #printer(printerId: string): ManagedPrinter {
    const printer = this.#printers.get(printerId);
    if (printer === undefined) throw new ServiceError('PRINTER_NOT_FOUND', 'Unknown printer.');
    return printer;
  }

  /** Make sure the link is online and the status is recent; refresh once if needed. */
  async #freshSnapshot(printer: ManagedPrinter): Promise<LinkSnapshot> {
    let snapshot = printer.link.snapshot();
    if (snapshot.connection !== 'online') throw notConnected(snapshot);
    if (!snapshot.fresh || snapshot.status === null) {
      await printer.link.refresh();
      snapshot = printer.link.snapshot();
    }
    if (snapshot.connection !== 'online') throw notConnected(snapshot);
    if (!snapshot.fresh || snapshot.status === null) {
      throw new ServiceError('LIVE_UNAVAILABLE', `Printer ${printer.config.id} has not reported a recent status; try again shortly.`);
    }
    return snapshot;
  }

  #prune(): void {
    const now = this.#now();
    for (const [id, plan] of this.#plans) if (plan.expiresAt <= now) this.#plans.delete(id);
    this.#wrongCodes = this.#wrongCodes.filter((at) => now - at < WRONG_CODE_WINDOW_MS);
    this.#prepares = this.#prepares.filter((at) => now - at < PREPARE_WINDOW_MS);
  }

  /** Refuse while confirmation is locked after too many wrong codes. */
  #checkLock(): void {
    if (this.#now() < this.#lockedUntil) {
      throw new ServiceError('CAPABILITY_UNAVAILABLE', `Too many wrong confirmation codes. Printing and resuming are locked until ${new Date(this.#lockedUntil).toISOString()}.`);
    }
  }

  async #wrongCode(plan: Plan): Promise<never> {
    plan.attempts += 1;
    if (plan.attempts >= MAX_ATTEMPTS) this.#plans.delete(plan.planId);
    this.#wrongCodes.push(this.#now());
    if (this.#wrongCodes.length >= MAX_WRONG_CODES) {
      this.#lockedUntil = this.#now() + WRONG_CODE_WINDOW_MS;
      this.#wrongCodes = [];
      for (const [id, pending] of this.#plans) if (pending.code !== null) this.#plans.delete(id);
      const th = this.#language === 'th';
      await this.#notifier?.send({
        event: 'confirmation',
        printerId: plan.printerId,
        title: th ? 'ล็อกการยืนยันการพิมพ์' : 'Print confirmation locked',
        message: th
          ? 'มีการใส่รหัสยืนยันผิดหลายครั้ง จึงล็อกการพิมพ์และการพิมพ์ต่อไว้ 1 ชั่วโมง หากไม่ใช่คุณ ให้เปลี่ยน token ของ HTTP'
          : 'Several wrong confirmation codes were entered, so printing and resuming are locked for 1 hour. If this was not you, change the HTTP token.',
        priority: 'high',
        tags: ['lock'],
      }).catch(() => false);
      throw new ServiceError('CONFIRMATION_REQUIRED', 'Too many wrong codes; printing and resuming are locked for 1 hour.');
    }
    throw new ServiceError('CONFIRMATION_REQUIRED', plan.attempts >= MAX_ATTEMPTS
      ? 'Wrong code too many times; the plan was cancelled. Prepare a new one.'
      : 'The code does not match. Ask the owner for the code from the notification.');
  }

  async preparePrint(input: { printerId: string; modelId: string } & PrintOptionsInput): Promise<PlanView> {
    const printer = this.#printer(input.printerId);
    const model = this.#models.get(input.modelId);
    if (!model.sliced || model.slice === null) throw new ServiceError('INVALID_ARGUMENT', 'This model is not sliced, so it cannot be printed.');
    const plate = input.plate ?? model.slice.plates[0]!;
    if (!model.slice.plates.includes(plate)) throw new ServiceError('INVALID_ARGUMENT', `Plate ${plate} is not in this file. Available plates: ${model.slice.plates.join(', ')}.`);
    const warnings: string[] = [];
    const expected = printer.config.sliceModelId;
    if (expected !== null) {
      if (model.slice.printerModelId === null) throw new ServiceError('INVALID_ARGUMENT', `The file does not declare which printer it was sliced for; ${printer.config.id} requires ${expected}.`);
      if (model.slice.printerModelId !== expected) {
        throw new ServiceError('INVALID_ARGUMENT', `The file was sliced for printer model ${model.slice.printerModelId}, not ${expected} (${printer.config.model}). Re-slice it for this printer.`);
      }
    } else {
      warnings.push(`This printer has no sliceModelId in the config, so the file's target printer (${model.slice.printerModelId ?? 'unknown'}) was not checked.`);
    }
    const snapshot = await this.#freshSnapshot(printer);
    const state = snapshot.status!.state;
    if (!PRINTABLE.has(state)) throw new ServiceError('CAPABILITY_UNAVAILABLE', `Printer ${printer.config.id} is ${state}; a new print needs it idle, finished or failed.`);
    if (snapshot.status!.printError !== null) warnings.push(`The printer still reports error ${snapshot.status!.printError}.`);
    const defaults: PrintDefaults = printer.config.printDefaults;
    const plan: Plan = {
      planId: randomUUID(),
      action: 'print',
      printerId: printer.config.id,
      modelId: model.id,
      options: {
        plate,
        useAms: input.useAms ?? defaults.useAms,
        amsMapping: [...(input.amsMapping ?? defaults.amsMapping)],
        bedLeveling: input.bedLeveling ?? defaults.bedLeveling,
        timelapse: input.timelapse ?? defaults.timelapse,
        flowCalibration: defaults.flowCalibration,
        vibrationCalibration: defaults.vibrationCalibration,
        layerInspect: defaults.layerInspect,
      },
      expiresAt: this.#now() + PLAN_TTL_MS,
      code: null,
      attempts: 0,
    };
    return this.#issue(plan, printer, model.name, warnings);
  }

  async prepareResume(input: { printerId: string }): Promise<PlanView> {
    const printer = this.#printer(input.printerId);
    const snapshot = await this.#freshSnapshot(printer);
    if (snapshot.status!.state !== 'paused') throw new ServiceError('CAPABILITY_UNAVAILABLE', `Printer ${printer.config.id} is ${snapshot.status!.state}; only a paused print can be resumed.`);
    const warnings = snapshot.status!.printError === null ? [] : [`The printer reports error ${snapshot.status!.printError}; fix the cause before resuming.`];
    const plan: Plan = {
      planId: randomUUID(), action: 'resume', printerId: printer.config.id, modelId: null,
      options: { plate: 0, useAms: false, amsMapping: [], bedLeveling: false, timelapse: false, flowCalibration: false, vibrationCalibration: false, layerInspect: false },
      expiresAt: this.#now() + PLAN_TTL_MS, code: null, attempts: 0,
    };
    return this.#issue(plan, printer, snapshot.status!.jobName ?? 'paused print', warnings);
  }

  async #issue(plan: Plan, printer: ManagedPrinter, jobName: string, warnings: string[]): Promise<PlanView> {
    this.#prune();
    this.#checkLock();
    if (this.#prepares.length >= MAX_PREPARES) throw new ServiceError('CAPABILITY_UNAVAILABLE', 'Too many print requests in the last 10 minutes; wait a few minutes.');
    this.#prepares.push(this.#now());
    if (this.#confirmation === 'notification-code') {
      plan.code = this.#code();
      const th = this.#language === 'th';
      const verb = plan.action === 'print' ? (th ? 'พิมพ์' : 'print') : (th ? 'พิมพ์ต่อ' : 'resume');
      const delivered = await this.#notifier!.send({
        event: 'confirmation',
        printerId: printer.config.id,
        title: th ? `${printer.config.id}: ขอยืนยันการ${verb}` : `${printer.config.id}: confirm ${verb}`,
        message: th
          ? `รหัสยืนยัน ${plan.code} สำหรับ${verb} "${jobName}" (หมดอายุใน 5 นาที) ตรวจว่าฐานพิมพ์ว่างและเครื่องพร้อมก่อนบอกรหัสนี้กับ agent`
          : `Code ${plan.code} to ${verb} "${jobName}" (expires in 5 minutes). Make sure the build plate is clear and the printer is ready before giving this code to the agent.`,
        priority: 'high',
        tags: ['key'],
      });
      if (!delivered) throw new ServiceError('CAPABILITY_UNAVAILABLE', 'The confirmation code could not be delivered to the owner; nothing was sent to the printer.');
    }
    this.#plans.set(plan.planId, plan);
    return {
      planId: plan.planId,
      action: plan.action,
      printerId: plan.printerId,
      printerModel: printer.config.model,
      modelId: plan.modelId,
      jobName,
      plate: plan.action === 'print' ? plan.options.plate : null,
      useAms: plan.action === 'print' ? plan.options.useAms : null,
      amsMapping: plan.action === 'print' ? [...plan.options.amsMapping] : null,
      expiresAt: new Date(plan.expiresAt).toISOString(),
      confirmation: plan.code === null ? 'agent' : 'code-sent-to-owner',
      instructions: plan.code === null
        ? 'Ask the owner to confirm, then call confirm_print_action with this planId.'
        : 'A 6-digit code was pushed to the owner\'s phone. Ask the owner for it, then call confirm_print_action with this planId and the code. Never guess the code.',
      warnings,
    };
  }

  async confirm(input: { planId: string; code?: string | undefined }): Promise<ActionResult> {
    this.#prune();
    const plan = this.#plans.get(input.planId);
    if (plan === undefined) throw new ServiceError('PLAN_NOT_FOUND', 'Unknown, used or expired plan; prepare a new one.');
    if (plan.code !== null) {
      this.#checkLock();
      const given = Buffer.from(String(input.code ?? ''), 'utf8');
      const expected = Buffer.from(plan.code, 'utf8');
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) await this.#wrongCode(plan);
    }
    if (this.#busy.has(plan.printerId)) {
      throw new ServiceError('CAPABILITY_UNAVAILABLE', `Another print or resume is being sent to ${plan.printerId}; the plan is kept, try again when it finishes.`);
    }
    this.#plans.delete(plan.planId);
    const printer = this.#printer(plan.printerId);
    this.#busy.add(plan.printerId);
    try {
      return await this.#confirmed(plan, printer);
    } finally {
      this.#busy.delete(plan.printerId);
    }
  }

  async #confirmed(plan: Plan, printer: ManagedPrinter): Promise<ActionResult> {
    const snapshot = await this.#freshSnapshot(printer);
    const state = snapshot.status!.state;
    if (plan.action === 'resume') {
      if (state !== 'paused') throw new ServiceError('STALE_PLAN', `Printer ${plan.printerId} is now ${state}; nothing was resumed.`);
      return this.#command(printer, { kind: 'resume' }, 'resume');
    }
    if (!PRINTABLE.has(state)) throw new ServiceError('STALE_PLAN', `Printer ${plan.printerId} is now ${state}; the print was not started.`);
    const model = this.#models.get(plan.modelId!);
    const remoteName = remoteFileName(model);
    let remotePath: string;
    try {
      remotePath = await this.#upload(printer.config, this.#models.slicedPath(model.id), remoteName);
    } catch (error) {
      throw new ServiceError('LIVE_UNAVAILABLE', error instanceof Error ? error.message : 'Upload failed.');
    }
    // The upload takes a while; someone may have started a job at the printer meanwhile.
    const after = printer.link.snapshot();
    if (after.connection !== 'online' || !after.fresh || after.status === null || !PRINTABLE.has(after.status.state)) {
      const now = after.status === null || !after.fresh ? 'without a recent status' : after.status.state;
      throw new ServiceError('STALE_PLAN', `Printer ${plan.printerId} is now ${now}. The file was uploaded but the print was not started; prepare a new plan.`);
    }
    const job: ProjectFileJob = {
      url: printer.config.fileUrl.replace('{path}', remotePath.replace(/^\/+/, '')),
      fileName: remoteName,
      md5: model.md5!,
      ...plan.options,
    };
    return this.#command(printer, { kind: 'project_file', job }, 'print');
  }

  /** Refused only when a recent status shows no print; otherwise the command is sent (it is safe to over-send). */
  #checkActive(printerId: string, snapshot: LinkSnapshot, action: 'pause' | 'stop'): void {
    if (snapshot.connection !== 'online') throw notConnected(snapshot);
    if (snapshot.fresh && snapshot.status !== null && INACTIVE.has(snapshot.status.state)) {
      throw new ServiceError('CAPABILITY_UNAVAILABLE', `Printer ${printerId} is ${snapshot.status.state}; there is no print to ${action}.`);
    }
  }

  async pause(printerId: string): Promise<ActionResult> {
    const printer = this.#printer(printerId);
    this.#checkActive(printerId, printer.link.snapshot(), 'pause');
    return this.#command(printer, { kind: 'pause' }, 'pause');
  }

  async stop(printerId: string): Promise<ActionResult> {
    const printer = this.#printer(printerId);
    this.#checkActive(printerId, printer.link.snapshot(), 'stop');
    this.#onOwnerStop(printerId, true);
    let result: ActionResult;
    try {
      result = await this.#command(printer, { kind: 'stop' }, 'stop');
    } catch (error) {
      this.#onOwnerStop(printerId, false);
      throw error;
    }
    if (result.outcome === 'rejected') this.#onOwnerStop(printerId, false);
    return result;
  }

  async #command(printer: ManagedPrinter, request: PrinterRequest, action: string): Promise<ActionResult> {
    const starting = action === 'print' || action === 'resume';
    const expected: ReadonlySet<PrintState> = new Set<PrintState>(
      starting ? ['preparing', 'printing'] : action === 'pause' ? ['paused'] : ['idle', 'failed', 'finished'],
    );
    const before = printer.link.snapshot().status;
    let stop: () => void = () => undefined;
    const reached = new Promise<PrintState | null>((resolve) => {
      const timer = setTimeout(() => { resolve(null); }, this.#startWaitMs);
      const unsubscribe = printer.link.onChange((snapshot) => {
        const status = snapshot.status;
        if (status === null) return;
        if (expected.has(status.state)) resolve(status.state);
        // A new failure (not the one left over from an earlier print) means the start went wrong.
        else if (starting && status.state === 'failed' && (before?.state !== 'failed' || status.printError !== before.printError)) resolve('failed');
      });
      stop = () => { clearTimeout(timer); unsubscribe(); };
    });
    let outcome: SendOutcome;
    try {
      outcome = await printer.link.send(request);
    } catch (error) {
      stop();
      throw new ServiceError('LIVE_UNAVAILABLE', error instanceof LinkError ? error.message : 'The command could not be sent.');
    }
    const rejected = outcome.acked && outcome.result !== null && outcome.result.toLowerCase() !== 'success';
    if (rejected) {
      stop();
      const reply = `${outcome.acked ? outcome.result : ''}${outcome.acked && outcome.reason ? `: ${outcome.reason}` : ''}`;
      const hint = /verify/i.test(reply) ? ' The printer rejected an unsigned command: enable LAN-only mode and Developer Mode on the printer.' : '';
      return { printerId: printer.config.id, action, outcome: 'rejected', printerReply: reply, state: printer.link.snapshot().status?.state ?? null, message: `The printer rejected the ${action} command.${hint}` };
    }
    const state = await reached;
    stop();
    const reply = outcome.acked ? [outcome.result, outcome.reason].filter(Boolean).join(': ') || null : null;
    if (state === 'failed' && starting) {
      const error = printer.link.snapshot().status?.printError ?? null;
      return {
        printerId: printer.config.id, action, outcome: 'failed', printerReply: reply, state,
        message: `The printer took the ${action} command but then reported the print as failed${error === null ? '' : ` (print_error ${error})`}. Check the printer screen or camera.`,
      };
    }
    if (state !== null) {
      return { printerId: printer.config.id, action, outcome: 'accepted', printerReply: reply, state, message: `The printer is now ${state}.` };
    }
    return {
      printerId: printer.config.id,
      action,
      outcome: outcome.acked ? 'accepted' : 'no-ack',
      printerReply: reply,
      state: printer.link.snapshot().status?.state ?? null,
      message: `The ${action} command was sent but the printer state did not change within ${Math.round(this.#startWaitMs / 1000)} s. Check the printer screen or camera.`,
    };
  }
}
