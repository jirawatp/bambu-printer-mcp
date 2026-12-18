import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import {
  CAMERA_FAILURE_TEXT,
  CameraError,
  CameraHub,
  JPEG_CAMERA_PORT,
  JpegFrameReader,
  MAX_FRAME_BYTES,
  MjpegSplitter,
  RTSPS_CAMERA_PORT,
  cameraKindFor,
  ffmpegArgs,
  jpegCameraSource,
  jpegLoginPacket,
  rtspsCameraSource,
  startLoopbackProxy,
} from '../src/camera.js';
import type { CameraFailure, CameraHandlers, ChildLike, LoopbackProxy, ProxySocket } from '../src/camera.js';
import type { TlsTarget } from '../src/lan-tls.js';
import { P_CA, P_CODE, P_HOST, P_SERIAL, manualTime, pipeRecorder, tick, ticks } from './printer-helpers.js';

const PRINTER = { host: P_HOST, serial: P_SERIAL, accessCode: P_CODE, caPem: P_CA };

/** A small synthetic JPEG: start marker, some bytes, end marker. */
function jpeg(fill: number, size = 32): Buffer {
  const bytes = Buffer.alloc(size, fill);
  bytes[0] = 0xff; bytes[1] = 0xd8; bytes[size - 2] = 0xff; bytes[size - 1] = 0xd9;
  return bytes;
}

/** A port-6000 frame: 16-byte header with the little-endian payload size, then the JPEG. */
function framed(payload: Buffer): Buffer {
  const header = Buffer.alloc(16);
  header.writeUInt32LE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

function recorder() {
  const frames: Buffer[] = [];
  const ended: CameraFailure[] = [];
  const handlers: CameraHandlers = { frame: (frame) => { frames.push(frame); }, ended: (reason) => { ended.push(reason); } };
  return { frames, ended, handlers };
}

test('the port-6000 login packet layout', () => {
  const packet = jpegLoginPacket('12345678');
  assert.equal(packet.length, 80);
  assert.equal(packet.readUInt32LE(0), 0x40);
  assert.equal(packet.readUInt32LE(4), 0x3000);
  assert.equal(packet.readUInt32LE(8), 0);
  assert.equal(packet.readUInt32LE(12), 0);
  assert.equal(packet.subarray(16, 48).toString('ascii').replace(/\0+$/, ''), 'bblp');
  assert.equal(packet.subarray(48, 80).toString('ascii').replace(/\0+$/, ''), '12345678');
});

test('length-prefixed JPEG frames are reassembled across chunks and checked', () => {
  const reader = new JpegFrameReader();
  const stream = Buffer.concat([framed(jpeg(1)), framed(jpeg(2, 64))]);
  const frames = [...reader.push(stream.subarray(0, 10)), ...reader.push(stream.subarray(10, 50)), ...reader.push(stream.subarray(50))];
  assert.deepEqual(frames, [jpeg(1), jpeg(2, 64)]);
  assert.throws(() => new JpegFrameReader().push(framed(Buffer.alloc(32, 7))), /not-jpeg/);
  const huge = Buffer.alloc(16);
  huge.writeUInt32LE(MAX_FRAME_BYTES + 1, 0);
  assert.throws(() => new JpegFrameReader().push(huge), /frame-size/);
  const tiny = Buffer.alloc(16);
  tiny.writeUInt32LE(2, 0);
  assert.throws(() => new JpegFrameReader().push(tiny), /frame-size/);
});

test('MJPEG output is split at start and end markers, skipping noise', () => {
  const splitter = new MjpegSplitter();
  const stream = Buffer.concat([Buffer.from('noise'), jpeg(1), jpeg(2), Buffer.from([0xff])]);
  const frames = [...splitter.push(stream.subarray(0, 20)), ...splitter.push(stream.subarray(20, 41)), ...splitter.push(stream.subarray(41))];
  assert.deepEqual(frames, [jpeg(1), jpeg(2)]);
  assert.deepEqual(splitter.push(Buffer.from([0xd8, 9, 0xff, 0xd9])), [Buffer.from([0xff, 0xd8, 9, 0xff, 0xd9])], 'a marker split across chunks is kept');
  const runaway = new MjpegSplitter();
  runaway.push(Buffer.from([0xff, 0xd8]));
  assert.throws(() => runaway.push(Buffer.alloc(MAX_FRAME_BYTES)), /frame-size/);
});

test('JPEG camera source: verified TLS to port 6000, login, frames and every way it ends', async () => {
  const pipes = pipeRecorder();
  const source = jpegCameraSource(PRINTER, pipes.factory);
  const watch = recorder();
  const running = source(watch.handlers);
  const pipe = pipes.pipes[0]!;
  assert.deepEqual(pipe.target, { host: P_HOST, port: JPEG_CAMERA_PORT, serverName: P_SERIAL, caPem: P_CA });
  pipe.handlers.secure();
  assert.deepEqual(pipe.written, [jpegLoginPacket(P_CODE)]);
  pipe.handlers.data(framed(jpeg(3)));
  assert.deepEqual(watch.frames, [jpeg(3)]);
  pipe.handlers.closed();
  pipe.handlers.closed();
  assert.deepEqual(watch.ended, ['ended'], 'ends once');
  pipe.handlers.data(framed(jpeg(4)));
  assert.equal(watch.frames.length, 1, 'nothing after the end');
  running.stop();

  const cases: [(handlers: typeof pipe.handlers) => void, CameraFailure][] = [
    [(handlers) => { handlers.failed('tls-verify'); }, 'tls-verify'],
    [(handlers) => { handlers.failed('connect'); }, 'connect'],
    [(handlers) => { handlers.data(framed(Buffer.alloc(32, 1))); }, 'protocol'],
  ];
  for (const [signal, reason] of cases) {
    const failing = recorder();
    source(failing.handlers);
    signal(pipes.pipes.at(-1)!.handlers);
    assert.deepEqual(failing.ended, [reason]);
    assert.equal(pipes.pipes.at(-1)!.destroyed, 1);
  }

  const writeFails = recorder();
  source(writeFails.handlers);
  pipes.pipes.at(-1)!.writeThrows = true;
  pipes.pipes.at(-1)!.handlers.secure();
  assert.deepEqual(writeFails.ended, ['connect']);

  const stopped = recorder();
  const handle = source(stopped.handlers);
  handle.stop();
  pipes.pipes.at(-1)!.handlers.closed();
  assert.deepEqual(stopped.ended, [], 'a stopped source reports nothing');

  pipes.throwNext.value = true;
  const unreachable = recorder();
  source(unreachable.handlers).stop();
  await tick();
  assert.deepEqual(unreachable.ended, [], 'stopped before the deferred failure');
  pipes.throwNext.value = true;
  const refused = recorder();
  source(refused.handlers);
  await tick();
  assert.deepEqual(refused.ended, ['connect']);
});

class FakeChild extends EventEmitter implements ChildLike {
  readonly stdout = new EventEmitter();
  killed: (NodeJS.Signals | undefined)[] = [];
  kill(signal?: NodeJS.Signals): boolean {
    this.killed.push(signal);
    return true;
  }
}

function rtspsRig(options: { proxyFails?: boolean; spawnThrows?: boolean } = {}) {
  const proxies: (LoopbackProxy & { closed: number; failureValue: CameraFailure | null; target: TlsTarget })[] = [];
  const spawned: { command: string; args: string[]; child: FakeChild }[] = [];
  let resolveProxy: () => void = () => undefined;
  const source = rtspsCameraSource(PRINTER, { ffmpeg: { command: '/opt/homebrew/bin/ffmpeg', args: ['-threads', '1'], timeoutSeconds: 600 }, fps: 3, width: 960 }, {
    startProxy: (target) => new Promise((resolve, reject) => {
      if (options.proxyFails === true) {
        reject(new Error('listen failed'));
        return;
      }
      const proxy = { port: 41_234, closed: 0, failureValue: null as CameraFailure | null, target, failure: () => proxy.failureValue, close: () => { proxy.closed += 1; } };
      proxies.push(proxy);
      resolveProxy = () => { resolve(proxy); };
    }),
    spawn: (command, args) => {
      if (options.spawnThrows === true) throw new Error('spawn failed');
      const child = new FakeChild();
      spawned.push({ command, args, child });
      return child;
    },
  });
  return { source, proxies, spawned, ready: async () => { resolveProxy(); await ticks(); } };
}

test('RTSPS camera source: TLS stays in the proxy, ffmpeg reads loopback RTSP and its frames are split', async () => {
  const rig = rtspsRig();
  const watch = recorder();
  const running = rig.source(watch.handlers);
  await rig.ready();
  assert.deepEqual(rig.proxies[0]!.target, { host: P_HOST, port: RTSPS_CAMERA_PORT, serverName: P_SERIAL, caPem: P_CA });
  const { command, args, child } = rig.spawned[0]!;
  assert.equal(command, '/opt/homebrew/bin/ffmpeg');
  assert.deepEqual(args.slice(0, 2), ['-threads', '1'], 'configured ffmpeg args come first');
  const url = args[args.indexOf('-i') + 1]!;
  assert.equal(url, `rtsp://bblp:${encodeURIComponent(P_CODE)}@127.0.0.1:41234/streaming/live/1`);
  assert.equal(args[args.indexOf('-rtsp_transport') + 1], 'tcp');
  assert.equal(args[args.indexOf('-vf') + 1], "fps=3,scale='min(960,iw)':-2");
  assert.equal(args.at(-1), 'pipe:1');
  child.stdout.emit('data', Buffer.concat([jpeg(5), jpeg(6).subarray(0, 10)]));
  child.stdout.emit('data', jpeg(6).subarray(10));
  assert.deepEqual(watch.frames, [jpeg(5), jpeg(6)]);
  child.emit('exit');
  assert.deepEqual(watch.ended, ['ended']);
  assert.deepEqual(child.killed, ['SIGTERM']);
  assert.equal(rig.proxies[0]!.closed, 1);
  child.stdout.emit('data', jpeg(7));
  assert.equal(watch.frames.length, 2);
  running.stop();
  assert.equal(rig.proxies[0]!.closed, 2, 'stop is safe after the end');
});

test('RTSPS camera source: certificate, start-up and decoder failures', async () => {
  const verify = rtspsRig();
  const verifyWatch = recorder();
  verify.source(verifyWatch.handlers);
  await verify.ready();
  verify.proxies[0]!.failureValue = 'tls-verify';
  verify.spawned[0]!.child.emit('exit');
  assert.deepEqual(verifyWatch.ended, ['tls-verify'], 'the TLS failure explains why ffmpeg stopped');

  const missing = rtspsRig();
  const missingWatch = recorder();
  missing.source(missingWatch.handlers);
  await missing.ready();
  missing.spawned[0]!.child.emit('error');
  assert.deepEqual(missingWatch.ended, ['unavailable']);

  const throwing = rtspsRig({ spawnThrows: true });
  const throwingWatch = recorder();
  throwing.source(throwingWatch.handlers);
  await throwing.ready();
  assert.deepEqual(throwingWatch.ended, ['unavailable']);

  const noProxy = rtspsRig({ proxyFails: true });
  const noProxyWatch = recorder();
  noProxy.source(noProxyWatch.handlers);
  await ticks();
  assert.deepEqual(noProxyWatch.ended, ['connect']);

  const garbage = rtspsRig();
  const garbageWatch = recorder();
  garbage.source(garbageWatch.handlers);
  await garbage.ready();
  garbage.spawned[0]!.child.stdout.emit('data', Buffer.from([0xff, 0xd8]));
  garbage.spawned[0]!.child.stdout.emit('data', Buffer.alloc(MAX_FRAME_BYTES));
  assert.deepEqual(garbageWatch.ended, ['protocol']);

  const early = rtspsRig();
  const earlyWatch = recorder();
  early.source(earlyWatch.handlers).stop();
  await early.ready();
  assert.equal(early.proxies[0]!.closed, 1, 'a proxy that starts after stop is closed at once');
  assert.deepEqual(early.spawned, []);
  assert.deepEqual(earlyWatch.ended, []);
});

class FakeSocket extends EventEmitter implements ProxySocket {
  written: Buffer[] = [];
  destroyed = 0;
  write(chunk: Uint8Array): boolean {
    this.written.push(Buffer.from(chunk));
    return true;
  }
  destroy(): this {
    this.destroyed += 1;
    return this;
  }
}

class FakeServer extends EventEmitter {
  closed = 0;
  listening: { port: number; host: string } | null = null;
  constructor(readonly onConnection: (socket: ProxySocket) => void, readonly failListen: boolean, readonly addressValue: unknown) {
    super();
  }
  listen(port: number, host: string, callback: () => void): this {
    if (this.failListen) {
      queueMicrotask(() => { this.emit('error', new Error('EADDRINUSE')); });
      return this;
    }
    this.listening = { port, host };
    queueMicrotask(callback);
    return this;
  }
  address(): unknown { return this.addressValue; }
  close(): this {
    this.closed += 1;
    return this;
  }
}

function proxyRig(options: { failListen?: boolean; address?: unknown; openThrows?: boolean } = {}) {
  const servers: FakeServer[] = [];
  const pipes = pipeRecorder();
  pipes.throwNext.value = options.openThrows === true;
  const deps = {
    createServer: (onConnection: (socket: ProxySocket) => void) => {
      const server = new FakeServer(onConnection, options.failListen === true, options.address ?? { port: 50_000, address: '127.0.0.1' });
      servers.push(server);
      return server;
    },
    openPipe: pipes.factory,
  };
  return { deps, servers, pipes };
}

const TARGET: TlsTarget = { host: P_HOST, port: RTSPS_CAMERA_PORT, serverName: P_SERIAL, caPem: P_CA };

test('loopback proxy: listens on 127.0.0.1, joins one client to verified TLS, refuses a second', async () => {
  const rig = proxyRig();
  const proxy = await startLoopbackProxy(TARGET, rig.deps);
  const server = rig.servers[0]!;
  assert.deepEqual(server.listening, { port: 0, host: '127.0.0.1' });
  assert.equal(proxy.port, 50_000);
  const client = new FakeSocket();
  server.onConnection(client);
  assert.equal(server.closed, 1, 'no further clients are accepted');
  const pipe = rig.pipes.pipes[0]!;
  assert.deepEqual(pipe.target, TARGET);
  client.emit('data', Buffer.from('DESCRIBE'));
  assert.deepEqual(pipe.written, [], 'nothing reaches the printer before its certificate is verified');
  pipe.handlers.secure();
  assert.deepEqual(pipe.written, [Buffer.from('DESCRIBE')], 'held bytes are sent once verified');
  client.emit('data', Buffer.from('SETUP'));
  assert.deepEqual(pipe.written, [Buffer.from('DESCRIBE'), Buffer.from('SETUP')]);
  pipe.handlers.data(Buffer.from('RTSP/1.0 200 OK'));
  assert.deepEqual(client.written, [Buffer.from('RTSP/1.0 200 OK')]);
  const intruder = new FakeSocket();
  server.onConnection(intruder);
  assert.equal(intruder.destroyed, 1);
  pipe.handlers.failed('tls-verify');
  assert.equal(proxy.failure(), 'tls-verify');
  client.emit('error');
  client.emit('close');
  assert.equal(pipe.destroyed, 1);
  proxy.close();
  assert.ok(client.destroyed >= 2);
  assert.equal(pipe.destroyed, 2);
});

test('loopback proxy: other TLS failures, write failures, closed printer side and start-up errors', async () => {
  const rig = proxyRig();
  const proxy = await startLoopbackProxy(TARGET, rig.deps);
  const client = new FakeSocket();
  rig.servers[0]!.onConnection(client);
  const pipe = rig.pipes.pipes[0]!;
  client.emit('data', Buffer.from('x'));
  pipe.writeThrows = true;
  pipe.handlers.secure();
  assert.equal(client.destroyed, 1, 'a failed flush of held bytes drops the client');
  client.emit('data', Buffer.from('y'));
  assert.equal(client.destroyed, 2, 'a failed write after verification drops the client');
  pipe.handlers.closed();
  assert.equal(client.destroyed, 3);
  pipe.handlers.failed('connect');
  assert.equal(proxy.failure(), 'connect');

  const flood = proxyRig();
  await startLoopbackProxy(TARGET, flood.deps);
  const greedy = new FakeSocket();
  flood.servers[0]!.onConnection(greedy);
  greedy.emit('data', Buffer.alloc(40_000));
  assert.equal(greedy.destroyed, 0);
  greedy.emit('data', Buffer.alloc(30_000));
  assert.equal(greedy.destroyed, 1, 'more than 64 KiB before verification drops the client');
  assert.deepEqual(flood.pipes.pipes[0]!.written, []);

  const unopened = proxyRig({ openThrows: true, address: 'pipe-name' });
  const unopenedProxy = await startLoopbackProxy(TARGET, unopened.deps);
  assert.equal(unopenedProxy.port, 0, 'an address without a port falls back to 0');
  const lonely = new FakeSocket();
  unopened.servers[0]!.onConnection(lonely);
  assert.equal(unopenedProxy.failure(), 'connect');
  assert.equal(lonely.destroyed, 1);
  unopenedProxy.close();

  const busy = proxyRig({ failListen: true });
  await assert.rejects(startLoopbackProxy(TARGET, busy.deps), /EADDRINUSE/);
});

test('camera hub: one upstream shared by viewers and snapshots, stopped when idle', async () => {
  const time = manualTime(Date.parse('2026-12-18T10:00:00Z'));
  const starts: CameraHandlers[] = [];
  let stops = 0;
  const hub = new CameraHub('p1s', (handlers) => { starts.push(handlers); return { stop: () => { stops += 1; } }; }, { now: time.now, schedule: time.schedule, maxViewers: 3 });
  assert.deepEqual(hub.status(), { running: false, viewers: 0, lastFrameAt: null, problem: null });
  const seenA: Buffer[] = [];
  const seenB: Buffer[] = [];
  const offA = hub.subscribe((frame) => { seenA.push(frame); });
  assert.equal(starts.length, 1);
  starts[0]!.frame(jpeg(1));
  const offB = hub.subscribe((frame) => { seenB.push(frame); });
  assert.deepEqual(seenB, [jpeg(1)], 'a new viewer gets the latest frame at once');
  const offBroken = hub.subscribe(() => { throw new Error('viewer bug'); });
  assert.throws(() => hub.subscribe(() => undefined), (error: unknown) => error instanceof CameraError && /Too many camera viewers/.test(error.message));
  starts[0]!.frame(jpeg(2));
  assert.deepEqual(seenA, [jpeg(1), jpeg(2)]);
  assert.equal(starts.length, 1, 'never more than one upstream');
  assert.deepEqual(await hub.snapshot(), { jpeg: jpeg(2), capturedAt: '2026-12-18T10:00:00.000Z' });
  assert.deepEqual(hub.status(), { running: true, viewers: 3, lastFrameAt: '2026-12-18T10:00:00.000Z', problem: null });
  offA();
  offB();
  offBroken();
  time.advance(10_000);
  starts[0]!.frame(jpeg(3));
  time.advance(9_000);
  starts[0]!.frame(jpeg(3));
  time.advance(999);
  assert.equal(stops, 0, 'idle time counts from the last viewer leaving');
  time.advance(1);
  assert.equal(stops, 1);
  assert.equal(hub.status().running, false);
  starts[0]!.frame(jpeg(9));
  assert.equal(hub.status().lastFrameAt, '2026-12-18T10:00:19.000Z', 'frames from a stopped upstream are ignored');
  time.advance(10_000);
  const waiting = hub.snapshot(5_000);
  assert.equal(starts.length, 2, 'a snapshot with no recent frame starts the camera');
  starts[1]!.frame(jpeg(4));
  assert.deepEqual((await waiting).jpeg, jpeg(4));
  hub.close();
  hub.close();
  assert.equal(stops, 2);
  assert.equal(time.state.cancelled, 1);
  assert.throws(() => hub.subscribe(() => undefined), /closed/);
  await assert.rejects(hub.snapshot(), /closed/);
});

test('camera hub: snapshot timeouts, failures, retry spacing and the frame watchdog', async () => {
  const time = manualTime();
  const starts: CameraHandlers[] = [];
  const hub = new CameraHub('x1c', (handlers) => { starts.push(handlers); return { stop: () => { throw new Error('already gone'); } }; }, { now: time.now, schedule: time.schedule });
  const slow = hub.snapshot(3_000);
  time.advance(3_000);
  await assert.rejects(slow, /No picture arrived in time/);
  time.advance(12_000);
  assert.equal(hub.status().running, false, 'the watchdog ends an upstream that sends nothing for 15 s');
  assert.equal(hub.status().problem, CAMERA_FAILURE_TEXT.timeout);
  await assert.rejects(hub.snapshot(), (error: unknown) => error instanceof CameraError && error.message === CAMERA_FAILURE_TEXT.timeout, 'no retry before the retry interval');
  assert.equal(starts.length, 1);
  time.advance(5_000);
  const retried = hub.snapshot();
  assert.equal(starts.length, 2);
  starts[1]!.ended('tls-verify');
  await assert.rejects(retried, new RegExp(CAMERA_FAILURE_TEXT['tls-verify'].slice(0, 30)));
  const frames: Buffer[] = [];
  hub.subscribe((frame) => { frames.push(frame); });
  assert.equal(starts.length, 2, 'a viewer waits for the retry interval too');
  time.advance(5_000);
  assert.equal(starts.length, 3, 'then viewers reconnect by themselves');
  starts[2]!.frame(jpeg(8));
  assert.equal(hub.status().problem, null, 'a frame clears the problem');
  starts[1]!.frame(jpeg(7));
  assert.deepEqual(frames, [jpeg(8)], 'a replaced upstream is ignored');
  time.advance(4_000);
  const pending = hub.snapshot(60_000);
  hub.close();
  await assert.rejects(pending, /The camera is closed/);
});

test('camera hub: page polling keeps the camera on; stale frames are not replayed; a source that ends at once is not kept', async () => {
  const time = manualTime(Date.parse('2026-12-18T10:00:00Z'));
  const starts: CameraHandlers[] = [];
  let stops = 0;
  const hub = new CameraHub('p1s', (handlers) => { starts.push(handlers); return { stop: () => { stops += 1; } }; }, { now: time.now, schedule: time.schedule });
  const first = hub.snapshot(5_000);
  starts[0]!.frame(jpeg(1));
  await first;
  for (let second = 1; second <= 30; second += 1) {
    time.advance(1_000);
    if (second % 2 === 0) starts[0]!.frame(jpeg(2));
    await hub.snapshot();
  }
  assert.equal(stops, 0, 'snapshots served from the recent frame count as demand, so a watching page keeps the camera on');
  assert.equal(starts.length, 1);
  for (let second = 1; second <= 20; second += 1) {
    time.advance(1_000);
    if (second % 2 === 0) starts[0]!.frame(jpeg(3));
  }
  assert.equal(stops, 1, 'without demand the camera stops after the idle time');
  time.advance(10_000);
  const seen: Buffer[] = [];
  const off = hub.subscribe((frame) => { seen.push(frame); });
  assert.deepEqual(seen, [], 'an old frame is not shown to a new viewer as live');
  assert.equal(starts.length, 2);
  starts[1]!.frame(jpeg(5));
  assert.deepEqual(seen, [jpeg(5)]);
  off();
  hub.close();

  const quick = manualTime();
  let quickStops = 0;
  const instant = new CameraHub('x1c', (handlers) => { handlers.ended('connect'); return { stop: () => { quickStops += 1; } }; }, { now: quick.now, schedule: quick.schedule });
  await assert.rejects(instant.snapshot(), (error: unknown) => error instanceof CameraError && error.message === CAMERA_FAILURE_TEXT.connect);
  assert.equal(quickStops, 1, 'a source that ended inside its start is stopped, not kept');
  assert.equal(instant.status().running, false);
  instant.close();

  const eager = new CameraHub('x1c', (handlers) => { handlers.frame(jpeg(6)); return { stop: () => undefined }; }, { now: quick.now, schedule: quick.schedule });
  assert.deepEqual((await eager.snapshot()).jpeg, jpeg(6));
  assert.equal(eager.status().running, true, 'a frame inside the start keeps the source');
  eager.close();
});

test('camera hub defaults: real timer and clock', async () => {
  const starts: CameraHandlers[] = [];
  const hub = new CameraHub('a1', (handlers) => { starts.push(handlers); return { stop: () => undefined }; });
  const picture = hub.snapshot();
  starts[0]!.frame(jpeg(1));
  assert.deepEqual((await picture).jpeg, jpeg(1));
  hub.close();
});

test('auto camera protocol by model', () => {
  for (const model of ['A1', 'A1-mini', 'P1P', 'P1S']) assert.equal(cameraKindFor(model, 'auto'), 'jpeg');
  for (const model of ['X1C', 'H2D', 'X2D', 'P2S', 'P3C', 'H3C']) assert.equal(cameraKindFor(model, 'auto'), 'rtsps');
  assert.equal(cameraKindFor('P1S', 'rtsps'), 'rtsps');
  assert.deepEqual(ffmpegArgs({ ffmpeg: { command: 'ffmpeg', args: [], timeoutSeconds: 1 }, fps: 1, width: 320 }, 'rtsp://u').slice(0, 4), ['-hide_banner', '-loglevel', 'error', '-nostdin']);
});
