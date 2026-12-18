import type { LinkSnapshot } from './bambu-link.js';
import type { PrintState, PrintStatus } from './bambu-status.js';
import type { EventKind, Notification, Notifier, Priority } from './notifier.js';

/** A print event recorded for `get_print_events` and, when the owner wants it, pushed to the phone. */
export interface PrintEvent {
  id: number;
  at: string;
  printerId: string;
  event: Exclude<EventKind, 'confirmation'>;
  title: string;
  message: string;
  notified: boolean;
}

export interface WatchedLink {
  readonly printerId: string;
  snapshot(): LinkSnapshot;
  onChange(listener: (snapshot: LinkSnapshot) => void): () => void;
}

type Language = 'en' | 'th';

interface Text {
  title: string;
  message: string;
}

function percent(status: PrintStatus): string {
  return status.progressPercent === null ? '' : ` (${status.progressPercent}%)`;
}

function problems(status: PrintStatus): string {
  const parts: string[] = [];
  if (status.printError !== null) parts.push(`print_error ${status.printError}`);
  for (const entry of status.hms.filter((item) => item.severity !== 'info').slice(0, 3)) parts.push(`HMS ${entry.code} (${entry.severity})`);
  return parts.length === 0 ? '' : ` ${parts.join(', ')}.`;
}

function minutes(seconds: number | null): string {
  return seconds === null ? '?' : String(Math.round(seconds / 60));
}

const TEXT: Readonly<Record<Language, Record<Exclude<EventKind, 'confirmation'>, (printer: string, job: string, status: PrintStatus | null) => Text>>> = Object.freeze({
  en: {
    started: (printer, job, status) => ({ title: `${printer}: print started`, message: `${job} started. About ${minutes(status?.remainingSeconds ?? null)} min remaining.` }),
    finished: (printer, job) => ({ title: `${printer}: print finished`, message: `${job} is done. Remove it from the plate before the next print.` }),
    failed: (printer, job, status) => ({ title: `${printer}: print failed`, message: `${job} failed${status === null ? '' : percent(status)}.${status === null ? '' : problems(status)} Check the printer.` }),
    error: (printer, job, status) => ({ title: `${printer}: printer reports a problem`, message: `${job}:${status === null ? '' : problems(status)} Check the camera or the printer screen.` }),
    paused: (printer, job, status) => ({ title: `${printer}: print paused`, message: `${job} paused${status === null ? '' : percent(status)}.${status === null ? '' : problems(status)}` }),
    offline: (printer, job) => ({ title: `${printer}: connection lost`, message: `Lost contact with the printer during ${job}. It may still be printing; check it directly.` }),
    online: (printer) => ({ title: `${printer}: connection restored`, message: 'The print server is receiving printer status again.' }),
  },
  th: {
    started: (printer, job, status) => ({ title: `${printer}: เริ่มพิมพ์แล้ว`, message: `${job} เริ่มพิมพ์ เหลือประมาณ ${minutes(status?.remainingSeconds ?? null)} นาที` }),
    finished: (printer, job) => ({ title: `${printer}: พิมพ์เสร็จแล้ว`, message: `${job} เสร็จแล้ว เอาชิ้นงานออกจากฐานก่อนพิมพ์งานถัดไป` }),
    failed: (printer, job, status) => ({ title: `${printer}: พิมพ์ล้มเหลว`, message: `${job} ล้มเหลว${status === null ? '' : percent(status)}${status === null ? '' : problems(status)} กรุณาตรวจเครื่อง` }),
    error: (printer, job, status) => ({ title: `${printer}: เครื่องแจ้งปัญหา`, message: `${job}:${status === null ? '' : problems(status)} ดูกล้องหรือหน้าจอเครื่อง` }),
    paused: (printer, job, status) => ({ title: `${printer}: งานพิมพ์หยุดชั่วคราว`, message: `${job} หยุดชั่วคราว${status === null ? '' : percent(status)}${status === null ? '' : problems(status)}` }),
    offline: (printer, job) => ({ title: `${printer}: ขาดการเชื่อมต่อ`, message: `ติดต่อเครื่องไม่ได้ระหว่างพิมพ์ ${job} เครื่องอาจยังพิมพ์อยู่ กรุณาตรวจที่เครื่อง` }),
    online: (printer) => ({ title: `${printer}: เชื่อมต่อได้อีกครั้ง`, message: 'เซิร์ฟเวอร์รับสถานะจากเครื่องได้ตามปกติแล้ว' }),
  },
});

/** A failed state after the owner's own stop: reported plainly, not as an alarm. */
const STOPPED: Readonly<Record<Language, (printer: string, job: string) => Text>> = Object.freeze({
  en: (printer, job) => ({ title: `${printer}: print stopped`, message: `${job} was stopped as requested.` }),
  th: (printer, job) => ({ title: `${printer}: หยุดพิมพ์แล้ว`, message: `${job} หยุดพิมพ์ตามที่สั่ง` }),
});

/** print_error the printer reports when a job is cancelled ("task canceled", community documented). */
const CANCELLED_ERROR = '0300_400C';
/** A failure this soon after the owner asked to stop is taken as that stop. */
const OWNER_STOP_WINDOW_MS = 120_000;

const PRIORITY: Readonly<Record<Exclude<EventKind, 'confirmation'>, Priority>> = Object.freeze({
  started: 'low', finished: 'high', failed: 'urgent', error: 'urgent', paused: 'high', offline: 'high', online: 'low',
});

const TAGS: Readonly<Record<Exclude<EventKind, 'confirmation'>, string[]>> = Object.freeze({
  started: ['printer'], finished: ['white_check_mark'], failed: ['x'], error: ['warning'], paused: ['pause_button'], offline: ['electric_plug'], online: ['electric_plug'],
});

const ACTIVE: ReadonlySet<PrintState> = new Set<PrintState>(['preparing', 'printing', 'paused']);

interface PrinterTrack {
  status: PrintStatus | null;
  online: boolean;
  offlineSince: number | null;
  offlineNotified: boolean;
  hmsCodes: Set<string>;
  stopRequestedAt: number | null;
}

export interface WatcherOptions {
  notifier: Notifier | null;
  language?: Language;
  offlineAlertMs?: number;
  now?: () => number;
  schedule?: (callback: () => void, intervalMs: number) => () => void;
  maxEvents?: number;
}

/**
 * Turns status changes from printer links into events: print started, finished, failed, paused,
 * a new printer error or HMS warning, and lost/restored contact during an active print. Keeps the
 * latest events for `get_print_events` and pushes the ones the owner asked for.
 */
export class PrintWatcher {
  readonly #notifier: Notifier | null;
  readonly #language: Language;
  readonly #offlineAlertMs: number;
  readonly #now: () => number;
  readonly #maxEvents: number;
  readonly #events: PrintEvent[] = [];
  readonly #tracks = new Map<string, PrinterTrack>();
  readonly #unsubscribe: (() => void)[] = [];
  readonly #cancelTimer: () => void;
  readonly #deliveries = new Set<Promise<void>>();
  #nextId = 1;

  constructor(links: WatchedLink[], options: WatcherOptions) {
    this.#notifier = options.notifier;
    this.#language = options.language ?? 'en';
    this.#offlineAlertMs = options.offlineAlertMs ?? 120_000;
    this.#now = options.now ?? Date.now;
    this.#maxEvents = options.maxEvents ?? 200;
    for (const link of links) {
      const initial = link.snapshot();
      this.#tracks.set(link.printerId, {
        status: initial.status, online: initial.connection === 'online', offlineSince: null, offlineNotified: false,
        hmsCodes: new Set(initial.status?.hms.map((entry) => entry.code) ?? []), stopRequestedAt: null,
      });
      this.#unsubscribe.push(link.onChange((snapshot) => { this.#observe(snapshot); }));
    }
    const schedule = options.schedule ?? ((callback, intervalMs) => {
      const timer = setInterval(callback, intervalMs);
      timer.unref();
      return () => { clearInterval(timer); };
    });
    this.#cancelTimer = schedule(() => { this.#checkOffline(); }, 5_000);
  }

  /** Events after `afterId`, oldest first, optionally for one printer. */
  events(afterId = 0, printerId?: string): PrintEvent[] {
    return this.#events
      .filter((event) => event.id > afterId && (printerId === undefined || event.printerId === printerId))
      .map((event) => ({ ...event }));
  }

  /**
   * The owner asked to stop this printer's print (`requested`), so a failed state that follows is
   * reported as stopped; `false` withdraws that when the printer refused the stop.
   */
  noteOwnerStop(printerId: string, requested = true): void {
    const track = this.#tracks.get(printerId);
    if (track !== undefined) track.stopRequestedAt = requested ? this.#now() : null;
  }

  /** Resolves when every notification started so far has finished (used by tests and shutdown). */
  async settled(): Promise<void> {
    await Promise.all([...this.#deliveries]);
  }

  close(): void {
    this.#cancelTimer();
    for (const unsubscribe of this.#unsubscribe) unsubscribe();
  }

  #observe(snapshot: LinkSnapshot): void {
    const track = this.#tracks.get(snapshot.printerId);
    if (track === undefined) return;
    const online = snapshot.connection === 'online';
    if (online && !track.online) {
      if (track.offlineNotified) this.#record(snapshot.printerId, 'online', track.status);
      track.offlineSince = null;
      track.offlineNotified = false;
    } else if (!online && track.online) {
      track.offlineSince = this.#now();
    }
    track.online = online;
    const previous = track.status;
    const current = snapshot.status;
    if (current === null) return;
    track.status = current;
    if (previous === null) {
      // The first report after start-up is a baseline, not a change.
      track.hmsCodes = new Set(current.hms.map((entry) => entry.code));
      return;
    }
    let reported = false;
    if (current.state !== previous.state) {
      if (current.state === 'printing' && previous.state !== 'paused') { this.#record(snapshot.printerId, 'started', current); }
      else if (current.state === 'finished') { this.#record(snapshot.printerId, 'finished', current); }
      else if (current.state === 'failed') {
        const ownerStop = track.stopRequestedAt !== null && this.#now() - track.stopRequestedAt <= OWNER_STOP_WINDOW_MS;
        this.#record(snapshot.printerId, 'failed', current, ownerStop || current.printError === CANCELLED_ERROR);
        track.stopRequestedAt = null;
        reported = true;
      }
      else if (current.state === 'paused') { this.#record(snapshot.printerId, 'paused', current); reported = true; }
    }
    const newHms = current.hms.filter((entry) => entry.severity !== 'info' && !track.hmsCodes.has(entry.code));
    const newError = current.printError !== null && current.printError !== previous.printError;
    track.hmsCodes = new Set(current.hms.map((entry) => entry.code));
    if (!reported && (newError || newHms.length > 0)) this.#record(snapshot.printerId, 'error', current);
  }

  #checkOffline(): void {
    const now = this.#now();
    for (const [printerId, track] of this.#tracks) {
      if (track.online || track.offlineSince === null || track.offlineNotified) continue;
      if (track.status === null || !ACTIVE.has(track.status.state)) continue;
      if (now - track.offlineSince >= this.#offlineAlertMs) {
        track.offlineNotified = true;
        this.#record(printerId, 'offline', track.status);
      }
    }
  }

  #record(printerId: string, event: Exclude<EventKind, 'confirmation'>, status: PrintStatus | null, stopped = false): void {
    const job = status?.jobName ?? (this.#language === 'th' ? 'งานพิมพ์' : 'The print');
    const text = stopped ? STOPPED[this.#language](printerId, job) : TEXT[this.#language][event](printerId, job, status);
    const wanted = this.#notifier !== null && this.#notifier.wants(event);
    const entry: PrintEvent = { id: this.#nextId, at: new Date(this.#now()).toISOString(), printerId, event, ...text, notified: false };
    this.#nextId += 1;
    this.#events.push(entry);
    if (this.#events.length > this.#maxEvents) this.#events.shift();
    if (wanted) {
      const notification: Notification = { event, printerId, ...text, priority: stopped ? 'default' : PRIORITY[event], tags: stopped ? ['stop_button'] : TAGS[event] };
      const delivery = this.#notifier!.send(notification).then((ok) => { entry.notified = ok; });
      this.#deliveries.add(delivery);
      void delivery.finally(() => { this.#deliveries.delete(delivery); });
    }
  }
}
