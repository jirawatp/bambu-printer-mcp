import assert from 'node:assert/strict';
import test from 'node:test';
import { Notifier } from '../src/notifier.js';
import type { EventKind, FetchLike, Notification } from '../src/notifier.js';
import { PrintWatcher } from '../src/print-watcher.js';
import { FakeLink, manualTime, printStatus } from './printer-helpers.js';

function notifierRig(events: EventKind[] = ['started', 'finished', 'failed', 'error', 'paused', 'offline', 'online'], ok = true) {
  const sent: Notification[] = [];
  const fetchImpl: FetchLike = async (_url, init) => {
    const body = JSON.parse(init.body) as { title: string; message: string; priority: number; tags: string[] };
    sent.push({ event: 'finished', printerId: '', title: body.title, message: body.message, priority: 'default', tags: body.tags });
    return { ok };
  };
  const notifier = new Notifier({ ntfy: { server: 'https://ntfy.example.invalid', topic: 'synthetic_topic_123' }, events, offlineAlertSeconds: 120, language: 'en' }, fetchImpl);
  return { sent, notifier };
}

test('the first report is a baseline; later transitions become events and notifications', async () => {
  const link = new FakeLink('p3c', null);
  const time = manualTime(Date.parse('2026-12-18T10:00:00Z'));
  const { sent, notifier } = notifierRig();
  const watcher = new PrintWatcher([link], { notifier, now: time.now, schedule: time.schedule });
  link.setState('printing', { jobName: 'bracket', remainingSeconds: 3_600, progressPercent: 10 });
  assert.deepEqual(watcher.events(), [], 'a print already running at start-up is not announced');
  link.setState('paused', { progressPercent: 40 });
  link.setState('printing');
  link.setState('finished', { progressPercent: 100 });
  link.setState('idle');
  link.setState('printing', { jobName: 'gear', remainingSeconds: 600 });
  link.setState('failed', { printError: '0300_4000', progressPercent: 12, hms: [{ code: '0300_0100_0001_0007', severity: 'fatal' }] });
  await watcher.settled();
  const events = watcher.events();
  assert.deepEqual(events.map((event) => event.event), ['paused', 'finished', 'started', 'failed']);
  assert.equal(events[0]!.message, 'bracket paused (40%).');
  assert.equal(events[1]!.title, 'p3c: print finished');
  assert.equal(events[2]!.message, 'gear started. About 10 min remaining.');
  assert.equal(events[3]!.message, 'gear failed (12%). print_error 0300_4000, HMS 0300_0100_0001_0007 (fatal). Check the printer.');
  assert.equal(events[0]!.at, '2026-12-18T10:00:00.000Z');
  assert.ok(events.every((event) => event.notified));
  assert.equal(sent.length, 4);
  assert.deepEqual(watcher.events(events[1]!.id).map((event) => event.event), ['started', 'failed']);
  assert.deepEqual(watcher.events(0, 'other'), []);
  watcher.close();
  assert.equal(time.state.cancelled, 1);
  link.setState('paused');
  assert.equal(watcher.events().length, 4, 'closed watchers stop listening');
});

test('new printer errors and non-info HMS codes raise one error event each', async () => {
  const link = new FakeLink('p3c', printStatus({ state: 'printing', jobName: 'case', hms: [{ code: 'A', severity: 'serious' }] }));
  const time = manualTime();
  const watcher = new PrintWatcher([link], { notifier: null, now: time.now, schedule: time.schedule });
  link.setState('printing', { hms: [{ code: 'A', severity: 'serious' }] });
  link.setState('printing', { hms: [{ code: 'A', severity: 'serious' }, { code: 'B', severity: 'info' }] });
  assert.deepEqual(watcher.events(), [], 'known and info-level codes are quiet');
  link.setState('printing', { hms: [{ code: 'C', severity: 'common' }] });
  link.setState('printing', { printError: '0500_0001' });
  link.setState('printing', { printError: '0500_0001' });
  const events = watcher.events();
  assert.deepEqual(events.map((event) => event.event), ['error', 'error']);
  assert.equal(events[0]!.message, 'case: HMS C (common). Check the camera or the printer screen.');
  assert.equal(events[1]!.notified, false);
  watcher.close();
});

test('lost contact during a print is reported after the delay, then the recovery', async () => {
  const link = new FakeLink('p3c', printStatus({ state: 'printing', jobName: 'lid' }));
  const time = manualTime();
  const { sent, notifier } = notifierRig();
  const watcher = new PrintWatcher([link], { notifier, now: time.now, schedule: time.schedule, offlineAlertMs: 60_000 });
  link.update({ connection: 'retrying' });
  time.advance(59_999);
  assert.deepEqual(watcher.events(), []);
  time.advance(1);
  time.advance(10_000);
  link.update({ connection: 'online' });
  await watcher.settled();
  assert.deepEqual(watcher.events().map((event) => event.event), ['offline', 'online']);
  assert.match(watcher.events()[0]!.message, /Lost contact with the printer during lid/);
  assert.equal(sent.length, 2);
  link.update({ connection: 'retrying' });
  link.update({ connection: 'online' });
  assert.equal(watcher.events().length, 2, 'a short blip is not reported');
  watcher.close();
});

test('idle printers going offline are not alarms; unknown printers are ignored', () => {
  const link = new FakeLink('p3c', printStatus({ state: 'idle' }), 'connecting');
  const time = manualTime();
  const watcher = new PrintWatcher([link], { notifier: null, now: time.now, schedule: time.schedule, offlineAlertMs: 1_000 });
  link.update({ connection: 'online' });
  link.update({ connection: 'halted' });
  time.advance(5_000);
  link.update({ connection: 'online', status: null });
  const stranger = new FakeLink('other');
  for (const listener of link.listeners) listener(stranger.snapshot());
  assert.deepEqual(watcher.events(), []);
  watcher.close();
});

test('Thai messages, filtered notifications, failed delivery and the event cap', async () => {
  const link = new FakeLink('h3c', printStatus({ state: 'idle' }));
  const time = manualTime();
  const { sent, notifier } = notifierRig(['finished'], false);
  const watcher = new PrintWatcher([link], { notifier, language: 'th', now: time.now, schedule: time.schedule, maxEvents: 3 });
  link.setState('printing', { jobName: null, remainingSeconds: null });
  link.setState('paused', { progressPercent: null });
  link.setState('printing');
  link.setState('failed');
  link.setState('idle');
  link.setState('printing', { jobName: 'ฝาครอบ' });
  link.setState('finished');
  await watcher.settled();
  const events = watcher.events();
  assert.deepEqual(events.map((event) => event.event), ['failed', 'started', 'finished']);
  assert.equal(events[0]!.message, 'งานพิมพ์ ล้มเหลว กรุณาตรวจเครื่อง');
  assert.equal(events[1]!.message, 'ฝาครอบ เริ่มพิมพ์ เหลือประมาณ ? นาที');
  assert.equal(events[2]!.title, 'h3c: พิมพ์เสร็จแล้ว');
  assert.equal(sent.length, 1, 'only the events the owner chose are pushed');
  assert.equal(events[2]!.notified, false, 'a failed delivery is recorded');
  watcher.close();
});

test('every Thai template renders', () => {
  const link = new FakeLink('x1c', printStatus({ state: 'printing', jobName: 'job' }));
  const time = manualTime();
  const watcher = new PrintWatcher([link], { notifier: null, language: 'th', now: time.now, schedule: time.schedule, offlineAlertMs: 1 });
  link.setState('paused', { progressPercent: 5 });
  link.setState('printing', { printError: '0001_0002' });
  link.update({ connection: 'retrying' });
  time.advance(10);
  link.update({ connection: 'online' });
  const titles = watcher.events().map((event) => event.title);
  assert.deepEqual(titles, ['x1c: งานพิมพ์หยุดชั่วคราว', 'x1c: เครื่องแจ้งปัญหา', 'x1c: ขาดการเชื่อมต่อ', 'x1c: เชื่อมต่อได้อีกครั้ง']);
  watcher.close();
});

test('a failure right after the owner\'s stop, or a cancel code, is reported as stopped, not as an alarm', async () => {
  const link = new FakeLink('p3c', printStatus({ state: 'printing', jobName: 'vase' }));
  const other = new FakeLink('h3c', printStatus({ state: 'printing', jobName: 'gear' }));
  const time = manualTime(Date.parse('2026-12-18T10:00:00Z'));
  const { sent, notifier } = notifierRig();
  const watcher = new PrintWatcher([link, other], { notifier, now: time.now, schedule: time.schedule });
  watcher.noteOwnerStop('p3c');
  watcher.noteOwnerStop('not-configured');
  watcher.noteOwnerStop('not-configured', false);
  time.advance(30_000);
  link.setState('failed', { printError: '0300_4000' });
  other.setState('failed', { printError: '0300_400C' });
  link.setState('printing');
  time.advance(200_000);
  link.setState('failed', { printError: '0300_4001' });
  await watcher.settled();
  const events = watcher.events();
  assert.deepEqual(events.map((event) => [event.printerId, event.title]), [
    ['p3c', 'p3c: print stopped'], ['h3c', 'h3c: print stopped'], ['p3c', 'p3c: print started'], ['p3c', 'p3c: print failed'],
  ]);
  assert.equal(events[0]!.message, 'vase was stopped as requested.');
  assert.deepEqual(sent.map((message) => message.tags[0]), ['stop_button', 'stop_button', 'printer', 'x'], 'a real failure later is still an alarm');
  watcher.close();
  const thai = new PrintWatcher([link], { notifier: null, language: 'th', now: time.now, schedule: time.schedule });
  thai.noteOwnerStop('p3c');
  link.setState('printing');
  link.setState('failed');
  assert.equal(thai.events().at(-1)!.title, 'p3c: หยุดพิมพ์แล้ว');
  thai.noteOwnerStop('p3c');
  thai.noteOwnerStop('p3c', false);
  link.setState('printing');
  link.setState('failed', { printError: '0300_4001' });
  assert.equal(thai.events().at(-1)!.title, 'p3c: พิมพ์ล้มเหลว', 'a stop the printer refused does not hide a real failure');
  thai.close();
});

test('the default timer is created and cancelled on close', () => {
  const watcher = new PrintWatcher([new FakeLink()], { notifier: null });
  watcher.close();
  assert.deepEqual(watcher.events(), []);
});
