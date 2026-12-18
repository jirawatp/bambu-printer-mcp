import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_TIMINGS, FAILURE_TEXT, LinkError, MQTT_PORT, MQTT_USERNAME, PrinterLink } from '../src/bambu-link.js';
import type { LinkSnapshot, LinkTimings } from '../src/bambu-link.js';
import { classifyOutbound } from '../src/mqtt-codec.js';
import { connack, pingresp, publish, suback } from './lan-helpers.js';
import {
  P_CA, P_CODE, P_HOST, P_SERIAL, REPORT_TOPIC, REQUEST_TOPIC, manualTime, pipeRecorder, publishedJson, publishedTopic, ticks,
} from './printer-helpers.js';
import type { FakePipe } from './printer-helpers.js';

const report = (print: Record<string, unknown>): Buffer => Buffer.from(JSON.stringify({ print: { command: 'push_status', ...print } }));
const ack = (sequenceId: string, result = 'success', extra: Record<string, unknown> = {}, command = 'pause'): Buffer =>
  Buffer.from(JSON.stringify({ print: { command, sequence_id: sequenceId, result, ...extra } }));

function kinds(pipe: FakePipe): string[] {
  return pipe.written.map((frame) => classifyOutbound(frame) ?? (frame[0] === 0x30 ? `publish:${String(publishedJson(frame).print?.command ?? publishedJson(frame).pushing?.command)}` : 'other'));
}

function rig(timings: Partial<LinkTimings> = {}) {
  const time = manualTime();
  const recorder = pipeRecorder();
  const snapshots: LinkSnapshot[] = [];
  const link = new PrinterLink({
    printer: { id: 'p3c', model: 'P3C', host: P_HOST, serial: P_SERIAL, accessCode: P_CODE, caPem: P_CA },
    pipeFactory: recorder.factory,
    timings,
    now: time.now,
    schedule: time.schedule,
  });
  const unsubscribe = link.onChange((snapshot) => { snapshots.push(snapshot); });
  const pipe = (index = recorder.pipes.length - 1): FakePipe => recorder.pipes[index]!;
  async function online(): Promise<FakePipe> {
    const current = pipe();
    current.handlers.secure();
    await ticks();
    current.handlers.data(connack());
    await ticks();
    current.handlers.data(suback());
    await ticks();
    return current;
  }
  return { time, recorder, link, snapshots, unsubscribe, pipe, online };
}

test('connects with the vendor CA, serial SNI and fixed port, then subscribes and asks for a full report', async () => {
  const { link, recorder, online, snapshots } = rig();
  assert.equal(link.snapshot().connection, 'stopped');
  link.start();
  link.start();
  assert.equal(recorder.pipes.length, 1, 'start is idempotent');
  assert.deepEqual(recorder.pipes[0]!.target, { host: P_HOST, port: MQTT_PORT, serverName: P_SERIAL, caPem: P_CA });
  const pipe = await online();
  assert.deepEqual(kinds(pipe), ['connect', 'subscribe', 'publish:pushall']);
  const connect = pipe.written[0]!.toString('latin1');
  assert.ok(connect.includes(MQTT_USERNAME) && connect.includes(P_CODE), 'CONNECT carries the username and access code');
  assert.ok(pipe.written[1]!.toString('latin1').includes(REPORT_TOPIC));
  assert.equal(publishedTopic(pipe.written[2]!), REQUEST_TOPIC);
  assert.deepEqual(snapshots.map((snapshot) => snapshot.connection), ['connecting', 'online']);
  assert.equal(link.snapshot().fresh, false, 'no status yet');
  assert.equal(link.printerId, 'p3c');
});

test('full and partial reports merge; snapshots are fresh until the status goes stale', async () => {
  const { link, online, time, snapshots } = rig({ staleAfterMs: 10_000 });
  link.start();
  const pipe = await online();
  pipe.handlers.data(publish(REPORT_TOPIC, report({ gcode_state: 'RUNNING', mc_percent: 5, subtask_name: 'gear', hms: [{ attr: 0x0300_0100, code: 0x0002_0001 }] })));
  await ticks();
  pipe.handlers.data(publish(REPORT_TOPIC, report({ mc_percent: 6 })));
  await ticks();
  const snapshot = link.snapshot();
  assert.equal(snapshot.status?.state, 'printing');
  assert.equal(snapshot.status?.progressPercent, 6);
  assert.equal(snapshot.status?.jobName, 'gear');
  assert.equal(snapshot.fresh, true);
  assert.equal(snapshot.ageMs, 0);
  snapshot.status!.hms[0]!.code = 'tampered';
  assert.equal(link.snapshot().status?.hms[0]?.code, '0300_0100_0002_0001', 'snapshots are copies');
  assert.ok(snapshots.length >= 4);
  time.state.now += 10_001;
  assert.equal(link.snapshot().fresh, false);
  assert.equal(link.snapshot().ageMs, 10_001);
});

test('retained messages are never treated as current status; other topics are a protocol failure', async () => {
  const { link, online } = rig();
  link.start();
  const pipe = await online();
  pipe.handlers.data(publish(REPORT_TOPIC, report({ gcode_state: 'FINISH' }), 0x01));
  await ticks();
  assert.equal(link.snapshot().status, null);
  pipe.handlers.data(publish('device/OTHER/report', report({ gcode_state: 'FINISH' })));
  await ticks();
  assert.equal(link.snapshot().connection, 'retrying');
  assert.equal(link.snapshot().lastFailure, 'protocol');
});

test('a status from before a reconnect is not fresh until the printer reports again', async () => {
  const { link, online, pipe, time } = rig();
  link.start();
  const first = await online();
  first.handlers.data(publish(REPORT_TOPIC, report({ gcode_state: 'IDLE' })));
  await ticks();
  assert.equal(link.snapshot().fresh, true);
  first.handlers.closed();
  await ticks();
  time.advance(2_500);
  await online();
  const back = link.snapshot();
  assert.equal(back.connection, 'online');
  assert.equal(back.status?.state, 'idle', 'the old status is still shown');
  assert.equal(back.fresh, false, 'but it is not used to admit a print');
  pipe().handlers.data(publish(REPORT_TOPIC, report({ mc_percent: 40 })));
  await ticks();
  assert.equal(link.snapshot().fresh, false, 'a partial report does not confirm the old print state');
  pipe().handlers.data(publish(REPORT_TOPIC, report({ gcode_state: 'RUNNING' })));
  await ticks();
  assert.equal(link.snapshot().fresh, true);
});

test('send publishes an allowlisted request and resolves with the matching ack', async () => {
  const { link, online } = rig();
  link.start();
  const pipe = await online();
  const pending = link.send({ kind: 'pause' });
  const frame = pipe.written.at(-1)!;
  assert.equal(publishedTopic(frame), REQUEST_TOPIC);
  const body = publishedJson(frame).print!;
  assert.equal(body.command, 'pause');
  pipe.handlers.data(publish(REPORT_TOPIC, ack('999999', 'success')));
  // Another LAN client's reply that reuses our sequence id for a different command is not ours.
  pipe.handlers.data(publish(REPORT_TOPIC, ack(String(body.sequence_id), 'success', {}, 'stop')));
  pipe.handlers.data(publish(REPORT_TOPIC, ack(String(body.sequence_id), 'failed', { reason: 'mqtt message verify failed' })));
  await ticks();
  assert.deepEqual(await pending, { acked: true, result: 'failed', reason: 'mqtt message verify failed' });
});

test('send rejects while offline; unacked requests time out; refresh waits for the next report', async () => {
  const { link, online, time } = rig({ ackTimeoutMs: 5_000 });
  await assert.rejects(link.send({ kind: 'stop' }), LinkError);
  assert.equal(await link.refresh(), false);
  link.start();
  const pipe = await online();
  const unacked = link.send({ kind: 'resume' });
  time.advance(5_000);
  assert.deepEqual(await unacked, { acked: false, why: 'timeout' });
  const refreshed = link.refresh(2_000);
  assert.equal(kinds(pipe).at(-1), 'publish:pushall');
  pipe.handlers.data(publish(REPORT_TOPIC, report({ gcode_state: 'IDLE' })));
  await ticks();
  assert.equal(await refreshed, true);
  const stale = link.refresh(2_000);
  time.advance(2_000);
  assert.equal(await stale, false);
});

test('stop is idempotent, says DISCONNECT when online and settles pending requests', async () => {
  const { link, online, time, snapshots } = rig();
  link.stop();
  link.start();
  const pipe = await online();
  const pending = link.send({ kind: 'pause' });
  const waiting = link.refresh();
  link.stop();
  link.stop();
  assert.deepEqual(await pending, { acked: false, why: 'disconnected' });
  assert.equal(await waiting, false);
  assert.equal(kinds(pipe).at(-1), 'disconnect');
  assert.equal(pipe.destroyed, 1);
  assert.equal(time.state.cancelled, 1);
  assert.equal(snapshots.at(-1)?.connection, 'stopped');
});

test('authentication and certificate failures halt without retrying', async () => {
  for (const code of [4, 5]) {
    const { link, pipe, time, recorder } = rig();
    link.start();
    pipe().handlers.secure();
    await ticks();
    pipe().handlers.data(connack(code));
    await ticks();
    assert.equal(link.snapshot().connection, 'halted');
    assert.equal(link.snapshot().lastFailure, 'authentication');
    time.advance(600_000);
    assert.equal(recorder.pipes.length, 1, 'no retry');
    pipe().handlers.failed('connect');
    await ticks();
    assert.equal(link.snapshot().lastFailure, 'authentication', 'signals from the closed connection are ignored');
  }
  const { link, pipe } = rig();
  link.start();
  pipe().handlers.failed('tls-verify');
  await ticks();
  assert.equal(link.snapshot().connection, 'halted');
  assert.equal(FAILURE_TEXT[link.snapshot().lastFailure!].includes('Not retrying'), true);
  link.stop();
  assert.equal(link.snapshot().connection, 'stopped');
});

test('transient failures retry with doubling backoff that resets once online', async () => {
  const { link, pipe, time, recorder } = rig({ reconnectMinMs: 1_000, reconnectMaxMs: 3_000 });
  const random = Math.random;
  Math.random = () => 0;
  try {
    link.start();
    pipe().handlers.secure();
    await ticks();
    pipe().handlers.data(connack(3));
    await ticks();
    assert.equal(link.snapshot().connection, 'retrying');
    assert.equal(link.snapshot().lastFailure, 'connect-refused');
    time.advance(999);
    assert.equal(recorder.pipes.length, 1);
    time.advance(1);
    assert.equal(recorder.pipes.length, 2);
    pipe().handlers.closed();
    await ticks();
    time.advance(1_999);
    assert.equal(recorder.pipes.length, 2, 'second delay doubled');
    time.advance(1);
    assert.equal(recorder.pipes.length, 3);
    recorder.throwNext.value = true;
    pipe().handlers.failed('connect');
    await ticks();
    time.advance(3_000);
    assert.equal(recorder.pipes.length, 3, 'factory threw: still retrying');
    assert.equal(link.snapshot().lastFailure, 'connect');
    time.advance(3_000);
    assert.equal(recorder.pipes.length, 4, 'delay capped at the maximum');
    pipe().handlers.secure();
    await ticks();
    pipe().handlers.data(connack());
    await ticks();
    pipe().handlers.data(suback());
    await ticks();
    assert.equal(link.snapshot().connection, 'online');
    assert.equal(link.snapshot().lastFailure, null);
    pipe().handlers.closed();
    await ticks();
    time.advance(1_000);
    assert.equal(recorder.pipes.length, 5, 'backoff reset after success');
  } finally {
    Math.random = random;
  }
});

test('signals from a replaced connection are ignored', async () => {
  const { link, pipe, time, recorder } = rig({ reconnectMinMs: 1_000 });
  link.start();
  const first = pipe();
  first.handlers.closed();
  await ticks();
  time.advance(2_000);
  assert.equal(recorder.pipes.length, 2);
  first.handlers.secure();
  first.handlers.data(connack());
  first.handlers.failed('tls-verify');
  await ticks();
  assert.equal(link.snapshot().connection, 'connecting');
  assert.deepEqual(pipe().written, []);
});

test('protocol violations close the connection: bad order, bad SUBACK, malformed bytes', async () => {
  const cases: { name: string; drive: (pipe: FakePipe) => Promise<void>; failure: string }[] = [
    { name: 'connack before TLS auth phase', drive: async (p) => { p.handlers.data(connack()); }, failure: 'protocol' },
    { name: 'pingresp before online', drive: async (p) => { p.handlers.secure(); await ticks(); p.handlers.data(pingresp()); }, failure: 'protocol' },
    { name: 'suback with wrong id', drive: async (p) => { p.handlers.secure(); await ticks(); p.handlers.data(connack()); await ticks(); p.handlers.data(suback(2)); }, failure: 'protocol' },
    { name: 'suback refused', drive: async (p) => { p.handlers.secure(); await ticks(); p.handlers.data(connack()); await ticks(); p.handlers.data(suback(1, 0x80)); }, failure: 'subscription' },
    { name: 'suback granting qos 1', drive: async (p) => { p.handlers.secure(); await ticks(); p.handlers.data(connack()); await ticks(); p.handlers.data(suback(1, 1)); }, failure: 'protocol' },
    { name: 'suback before connack', drive: async (p) => { p.handlers.secure(); await ticks(); p.handlers.data(suback()); }, failure: 'protocol' },
    { name: 'malformed bytes', drive: async (p) => { p.handlers.secure(); await ticks(); p.handlers.data(Buffer.from([0x20, 0x05, 0, 0])); p.handlers.data(Buffer.from([0, 0, 0])); }, failure: 'protocol' },
    { name: 'publish before online', drive: async (p) => { p.handlers.secure(); await ticks(); p.handlers.data(publish(REPORT_TOPIC, '{}')); }, failure: 'protocol' },
  ];
  for (const { name, drive, failure } of cases) {
    const { link, pipe } = rig();
    link.start();
    await drive(pipe());
    await ticks();
    assert.equal(link.snapshot().connection, 'retrying', name);
    assert.equal(link.snapshot().lastFailure, failure, name);
    assert.equal(pipe().destroyed, 1, name);
  }
});

test('a second secure signal is ignored and a coalesced burst stops at the first failure', async () => {
  const { link, pipe, online } = rig();
  link.start();
  const current = await online();
  current.handlers.secure();
  await ticks();
  assert.equal(kinds(current).filter((kind) => kind === 'connect').length, 1);
  current.handlers.data(Buffer.concat([publish('device/OTHER/report', '{}'), publish(REPORT_TOPIC, report({ gcode_state: 'RUNNING' }))]));
  await ticks();
  assert.equal(link.snapshot().status, null);
  assert.equal(pipe().destroyed, 1);
});

test('keepalive pings, periodic full refresh and the inbound timeout', async () => {
  const { link, online, time } = rig({ keepAliveSeconds: 10, pushallIntervalMs: 12_000, ackTimeoutMs: 60_000 });
  link.start();
  const pipe = await online();
  time.advance(5_000);
  assert.equal(kinds(pipe).at(-1), 'pingreq');
  pipe.handlers.data(pingresp());
  await ticks();
  time.advance(5_000);
  assert.equal(kinds(pipe).at(-1), 'pingreq');
  pipe.handlers.data(pingresp());
  await ticks();
  time.advance(2_000);
  assert.equal(kinds(pipe).at(-1), 'publish:pushall');
  time.advance(12_999);
  assert.equal(link.snapshot().connection, 'online', 'just under 1.5 keepalive intervals of silence');
  time.advance(1);
  assert.equal(link.snapshot().connection, 'retrying');
  assert.equal(link.snapshot().lastFailure, 'timeout');
});

test('connect and subscribe deadlines', async () => {
  const connectPhase = rig({ connectTimeoutMs: 3_000 });
  connectPhase.link.start();
  connectPhase.time.advance(3_000);
  assert.equal(connectPhase.link.snapshot().lastFailure, 'timeout');
  const subscribePhase = rig({ subscribeTimeoutMs: 2_000 });
  subscribePhase.link.start();
  subscribePhase.pipe().handlers.secure();
  await ticks();
  subscribePhase.pipe().handlers.data(connack());
  await ticks();
  subscribePhase.time.advance(2_000);
  assert.equal(subscribePhase.link.snapshot().lastFailure, 'timeout');
});

test('a write failure drops the connection and settles the request', async () => {
  const { link, online } = rig();
  link.start();
  const pipe = await online();
  pipe.writeThrows = true;
  assert.deepEqual(await link.send({ kind: 'stop' }), { acked: false, why: 'disconnected' });
  assert.equal(link.snapshot().lastFailure, 'peer-closed');
});

test('a throwing listener does not break the link and unsubscribing stops delivery', async () => {
  const { link, online, unsubscribe, snapshots } = rig();
  link.onChange(() => { throw new Error('listener bug'); });
  link.start();
  await online();
  const count = snapshots.length;
  unsubscribe();
  link.stop();
  assert.equal(snapshots.length, count);
});

test('the default timings are conservative and the default timer starts and stops with the link', () => {
  assert.equal(DEFAULT_TIMINGS.reconnectMaxMs, 60_000);
  assert.ok(DEFAULT_TIMINGS.staleAfterMs > DEFAULT_TIMINGS.pushallIntervalMs);
  assert.throws(() => { (DEFAULT_TIMINGS as LinkTimings).tickMs = 1; }, TypeError);
  const recorder = pipeRecorder();
  const link = new PrinterLink({ printer: { id: 'x', model: 'P3C', host: P_HOST, serial: P_SERIAL, accessCode: P_CODE, caPem: P_CA }, pipeFactory: recorder.factory });
  link.start();
  link.stop();
  assert.equal(recorder.pipes.length, 1);
});
