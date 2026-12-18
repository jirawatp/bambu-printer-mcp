import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { CameraError } from '../src/camera.js';
import type { CameraViewer } from '../src/camera.js';
import { createHttpEndpoint, HEAVY_TOOLS, isHeavyRequest, SMALL_BODY_BYTES, startHttpServer } from '../src/http-server.js';
import type { NodeServerLike, RequestListener } from '../src/http-server.js';
import { createLiveApp } from '../src/live-app.js';
import { createLiveServer } from '../src/live-server.js';
import type { LiveRuntime } from '../src/live-server.js';
import { ModelStore } from '../src/model-store.js';
import { Notifier } from '../src/notifier.js';
import { PrintCoordinator } from '../src/print-coordinator.js';
import { PrintWatcher } from '../src/print-watcher.js';
import { connack, publish, suback } from './lan-helpers.js';
import {
  FakeLink, HTTP_TOKEN, P_CODE, REPORT_TOPIC, appConfig, manualTime, pipeRecorder, printStatus, printerConfig, publishedJson, slicedArchive, tick, ticks,
} from './printer-helpers.js';

const CODE = '654321';

async function runtimeRig(workDir: string) {
  const link = new FakeLink('p3c', printStatus({ state: 'idle' }));
  const time = manualTime();
  const messages: string[] = [];
  const notifier = new Notifier({ ntfy: { server: 'https://ntfy.example.invalid', topic: 'synthetic_topic_123' }, events: ['finished'], offlineAlertSeconds: 120, language: 'en' }, async (_url, init) => {
    messages.push(String((JSON.parse(init.body) as { message: string }).message));
    return { ok: true };
  });
  const models = new ModelStore({ workDir, slicer: null, openscad: null });
  const config = printerConfig();
  const coordinator = new PrintCoordinator({
    printers: [{ config, link }], models, notifier, confirmation: 'notification-code',
    uploader: async (_printer, _path, name) => `/${name}`, code: () => CODE, startWaitMs: 30,
  });
  const watcher = new PrintWatcher([link], { notifier, now: time.now, schedule: time.schedule });
  const runtime: LiveRuntime = { printers: [{ config, link }], models, coordinator, watcher, cameras: new Map() };
  return { link, runtime, messages, watcher };
}

type ToolResponse = Awaited<ReturnType<Client['callTool']>>;
const structured = (response: ToolResponse): Record<string, unknown> => response.structuredContent as Record<string, unknown>;

test('the MCP surface lists only the safe printer tools and runs the full print flow', { timeout: 20_000 }, async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'bambu-live-mcp-'));
  const { link, runtime, messages, watcher } = await runtimeRig(workDir);
  const server = createLiveServer(runtime);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'live-surface-test', version: '1.0.0' });
  await server.connect(serverSide);
  await client.connect(clientSide);
  try {
    const tools = (await client.listTools()).tools.map((tool) => tool.name).sort();
    assert.deepEqual(tools, [
      'confirm_print_action', 'get_camera_snapshot', 'get_print_events', 'get_printer_status', 'list_models', 'list_printers',
      'pause_print', 'prepare_print', 'prepare_resume', 'stop_print', 'submit_model',
    ]);
    const listed = structured(await client.callTool({ name: 'list_printers', arguments: {} })).result as Record<string, unknown>[];
    assert.equal(listed[0]!.printerId, 'p3c');
    assert.equal(listed[0]!.connection, 'online');
    assert.equal(JSON.stringify(listed).includes(P_CODE), false, 'no access code in tool output');
    assert.equal(JSON.stringify(listed).includes('192.168'), false, 'no address in tool output');
    const status = structured(await client.callTool({ name: 'get_printer_status', arguments: { printerId: 'p3c' } }));
    assert.equal((status.result as { status: { state: string } }).status.state, 'idle');
    const unknown = await client.callTool({ name: 'get_printer_status', arguments: { printerId: 'zz' } });
    assert.equal(unknown.isError, true);
    assert.equal(structured(unknown).code, 'PRINTER_NOT_FOUND');
    const submitted = structured(await client.callTool({ name: 'submit_model', arguments: { name: 'clip', format: 'gcode.3mf', content: slicedArchive([1]).toString('base64') } }));
    const model = submitted.result as { id: string; sliced: boolean };
    assert.equal(model.sliced, true);
    assert.equal((structured(await client.callTool({ name: 'list_models', arguments: {} })).result as unknown[]).length, 1);
    const plan = structured(await client.callTool({ name: 'prepare_print', arguments: { printerId: 'p3c', modelId: model.id } })).result as { planId: string };
    assert.match(messages[0]!, new RegExp(CODE));
    const wrong = await client.callTool({ name: 'confirm_print_action', arguments: { planId: plan.planId, code: '000000' } });
    assert.equal(structured(wrong).code, 'CONFIRMATION_REQUIRED');
    const malformed = await client.callTool({ name: 'confirm_print_action', arguments: { planId: plan.planId, code: '12ab' } });
    assert.equal(malformed.isError, true);
    link.reply = async () => { setImmediate(() => { link.setState('printing', { jobName: 'clip' }); }); return { acked: true, result: 'success', reason: null }; };
    const started = structured(await client.callTool({ name: 'confirm_print_action', arguments: { planId: plan.planId, code: CODE } }));
    assert.equal((started.result as { state: string }).state, 'printing');
    link.reply = async () => { setImmediate(() => { link.setState('paused'); }); return { acked: true, result: 'success', reason: null }; };
    assert.equal((structured(await client.callTool({ name: 'pause_print', arguments: { printerId: 'p3c' } })).result as { state: string }).state, 'paused');
    const resume = structured(await client.callTool({ name: 'prepare_resume', arguments: { printerId: 'p3c' } })).result as { planId: string };
    assert.ok(resume.planId);
    link.reply = async () => { setImmediate(() => { link.setState('idle'); }); return { acked: true, result: 'success', reason: null }; };
    assert.equal((structured(await client.callTool({ name: 'stop_print', arguments: { printerId: 'p3c' } })).result as { state: string }).state, 'idle');
    const events = structured(await client.callTool({ name: 'get_print_events', arguments: { printerId: 'p3c', afterId: 0 } })).result as { event: string }[];
    assert.deepEqual(events.map((event) => event.event), ['started', 'paused']);
    assert.equal((structured(await client.callTool({ name: 'get_print_events', arguments: {} })).result as unknown[]).length, 2);
    link.update({ connection: 'retrying', lastFailure: 'peer-closed' });
    const offline = structured(await client.callTool({ name: 'get_printer_status', arguments: { printerId: 'p3c' } })).result as { problem: string; statusAgeSeconds: number };
    assert.equal(offline.problem, 'The printer closed the connection.');
    assert.equal(offline.statusAgeSeconds, 1);
    link.update({ connection: 'connecting', lastFailure: null, ageMs: null });
    assert.equal((structured(await client.callTool({ name: 'get_printer_status', arguments: { printerId: 'p3c' } })).result as { statusAgeSeconds: null }).statusAgeSeconds, null);
    const broken: LiveRuntime = { ...runtime, models: { list: () => { throw new Error('SECRET path'); } } as unknown as ModelStore };
    const brokenServer = createLiveServer(broken);
    const [brokenClientSide, brokenServerSide] = InMemoryTransport.createLinkedPair();
    const brokenClient = new Client({ name: 'broken', version: '1.0.0' });
    await brokenServer.connect(brokenServerSide);
    await brokenClient.connect(brokenClientSide);
    const failure = await brokenClient.callTool({ name: 'list_models', arguments: {} });
    assert.deepEqual(structured(failure), { code: 'INTERNAL_ERROR', message: 'The operation failed.' });
    await brokenClient.close();
    await brokenServer.close();
  } finally {
    watcher.close();
    await client.close();
    await server.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

class FakeResponse extends EventEmitter {
  status = 0;
  headers: Record<string, string> = {};
  chunks: Buffer[] = [];
  headersSent = false;
  destroyed = false;
  backpressure = false;
  readonly done: Promise<void>;
  #finish!: () => void;

  constructor() {
    super();
    this.done = new Promise((resolve) => { this.#finish = resolve; });
  }

  writeHead(status: number, headers: Record<string, string>): this {
    this.status = status;
    this.headers = headers;
    this.headersSent = true;
    return this;
  }

  write(chunk: Uint8Array): boolean {
    this.chunks.push(Buffer.from(chunk));
    if (this.backpressure) {
      setImmediate(() => { this.emit('drain'); });
      return false;
    }
    return true;
  }

  end(chunk?: string): void {
    if (chunk !== undefined) this.chunks.push(Buffer.from(chunk));
    this.emit('close');
    this.#finish();
  }

  destroy(): void {
    this.destroyed = true;
    this.#finish();
  }

  text(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

function fakeRequest(options: { url: string; method?: string; headers?: Record<string, string | string[]>; body?: string | Buffer; chunks?: Buffer[] }) {
  const chunks = options.chunks ?? (options.body === undefined ? [] : [Buffer.from(options.body)]);
  return Object.assign(Readable.from(chunks), { url: options.url, method: options.method ?? 'POST', headers: options.headers ?? {} });
}

async function call(listener: RequestListener, options: Parameters<typeof fakeRequest>[0], response = new FakeResponse()): Promise<FakeResponse> {
  listener(fakeRequest(options) as never, response as never);
  await response.done;
  return response;
}

/** A fetch that delivers each request to the endpoint's listener in memory. */
function inMemoryFetch(listener: RequestListener, path: string) {
  return async (url: string | URL, init?: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => { headers[name] = value; });
    const body = init?.body === undefined || init.body === null ? undefined : Buffer.from(init.body as string);
    const target = new URL(String(url));
    assert.equal(target.pathname, path);
    const response = await call(listener, { url: target.pathname, method: init?.method ?? 'GET', headers, ...(body === undefined ? {} : { body }) });
    const empty = response.status === 204 || response.status === 304;
    return new Response(empty ? null : Buffer.concat(response.chunks), { status: response.status, headers: response.headers });
  };
}

test('HTTP: a real MCP client works through the token path; the token is required', { timeout: 20_000 }, async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'bambu-live-http-'));
  const { runtime, watcher } = await runtimeRig(workDir);
  const endpoint = createHttpEndpoint({ token: HTTP_TOKEN, createServer: () => createLiveServer(runtime) });
  try {
    const path = `/mcp/${HTTP_TOKEN}`;
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:8787${path}`), { fetch: inMemoryFetch(endpoint.listener, path) });
    const client = new Client({ name: 'phone-agent', version: '1.0.0' });
    await client.connect(transport);
    const result = await client.callTool({ name: 'list_printers', arguments: {} });
    assert.equal((structured(result).result as { printerId: string }[])[0]!.printerId, 'p3c');
    await client.close();
    const bearer = new StreamableHTTPClientTransport(new URL('http://127.0.0.1:8787/mcp'), {
      fetch: inMemoryFetch(endpoint.listener, '/mcp'), requestInit: { headers: { authorization: `Bearer ${HTTP_TOKEN}` } },
    });
    const second = new Client({ name: 'bearer-agent', version: '1.0.0' });
    await second.connect(bearer);
    assert.equal((await second.listTools()).tools.length, 11);
    await second.close();
  } finally {
    watcher.close();
    await endpoint.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

test('HTTP: wrong paths, missing or wrong tokens, oversized and malformed bodies are refused', async () => {
  const created: number[] = [];
  const endpoint = createHttpEndpoint({ token: HTTP_TOKEN, maxBodyBytes: 64, createServer: () => { created.push(1); throw new Error('not reached'); } });
  try {
    const cases: [Parameters<typeof fakeRequest>[0], number][] = [
      [{ url: '/', method: 'GET' }, 404],
      [{ url: '/admin' }, 404],
      [{ url: '/mcp', body: '{}' }, 401],
      [{ url: '/mcp/wrong-token', body: '{}' }, 401],
      [{ url: '/mcp', headers: { authorization: 'Bearer wrong' }, body: '{}' }, 401],
      [{ url: '/mcp', headers: { authorization: `Basic ${HTTP_TOKEN}` }, body: '{}' }, 401],
      [{ url: `/mcp/${HTTP_TOKEN}`, body: 'x'.repeat(65) }, 413],
      [{ url: `/mcp/${HTTP_TOKEN}`, chunks: [Buffer.alloc(40), Buffer.alloc(40)] }, 413],
      [{ url: `/mcp/${HTTP_TOKEN}`, body: '{not json' }, 400],
    ];
    for (const [request, status] of cases) {
      const response = await call(endpoint.listener, request);
      assert.equal(response.status, status, `${request.url} ${request.method ?? 'POST'}`);
      assert.equal(response.headers['cache-control'], 'no-store');
      assert.equal(response.text().includes(HTTP_TOKEN), false);
    }
    assert.deepEqual(created, [], 'no MCP server is created for refused requests');
    const get = await call(endpoint.listener, { url: `/mcp/${HTTP_TOKEN}/`, method: 'GET', headers: { accept: 'text/event-stream', 'x-multi': ['a', 'b'] } });
    assert.equal(get.status, 405, 'stateless serving has no GET stream');
    const noUrl = new FakeResponse();
    endpoint.listener(Object.assign(Readable.from([]), { headers: {} }) as never, noUrl as never);
    await noUrl.done;
    assert.equal(noUrl.status, 404);
  } finally {
    await endpoint.close();
  }
});

test('HTTP: handler failures become a generic 500 or a dropped stream', async () => {
  const errors: string[] = [];
  const endpoint = createHttpEndpoint({ token: HTTP_TOKEN, createServer: () => { throw new Error('SECRET factory failure'); }, onError: (message) => { errors.push(message); } });
  try {
    const initialize = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    const response = await call(endpoint.listener, { url: `/mcp/${HTTP_TOKEN}`, headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: initialize });
    assert.ok(response.status >= 400, String(response.status));
    assert.doesNotMatch(response.text(), /SECRET/);
    const throwing = new FakeResponse();
    let writes = 0;
    throwing.writeHead = function writeHead(this: FakeResponse, status: number) {
      writes += 1;
      if (writes === 1) { this.headersSent = true; throw new Error('socket gone'); }
      this.status = status;
      return this;
    } as never;
    await call(endpoint.listener, { url: `/mcp/${HTTP_TOKEN}`, method: 'GET' }, throwing);
    assert.equal(throwing.destroyed, true);
    const early = new FakeResponse();
    early.writeHead = function writeHead(this: FakeResponse, status: number, headers: Record<string, string>) {
      if (status !== 500) throw new Error('first write fails');
      this.status = status;
      this.headers = headers;
      return this;
    } as never;
    await call(endpoint.listener, { url: `/mcp/${HTTP_TOKEN}`, method: 'GET' }, early);
    assert.equal(early.status, 500);
    assert.deepEqual(errors, ['An HTTP request failed.', 'An HTTP request failed.']);
    const quiet = createHttpEndpoint({ token: HTTP_TOKEN, createServer: () => { throw new Error('x'); } });
    const silent = new FakeResponse();
    silent.writeHead = (() => { throw new Error('fails'); }) as never;
    silent.headersSent = true;
    await call(quiet.listener, { url: `/mcp/${HTTP_TOKEN}`, method: 'GET' }, silent);
    assert.equal(silent.destroyed, true);
    await quiet.close();
  } finally {
    await endpoint.close();
  }
});

test('HTTP: streamed bodies respect backpressure', { timeout: 20_000 }, async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'bambu-live-sse-'));
  const { runtime, watcher } = await runtimeRig(workDir);
  const endpoint = createHttpEndpoint({ token: HTTP_TOKEN, createServer: () => createLiveServer(runtime) });
  try {
    const initialize = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    const response = new FakeResponse();
    response.backpressure = true;
    await call(endpoint.listener, { url: `/mcp/${HTTP_TOKEN}`, headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: initialize }, response);
    assert.equal(response.status, 200);
    assert.match(response.text(), /bambu-printer-mcp/);
  } finally {
    watcher.close();
    await endpoint.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

const PICTURE = Buffer.from([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]);

/** A scriptable camera for the HTTP routes and the MCP tool. */
function fakeCamera(options: { snapshot?: () => Promise<{ jpeg: Buffer; capturedAt: string }>; full?: boolean } = {}) {
  const viewers = new Set<(frame: Buffer) => void>();
  let unsubscribed = 0;
  const camera: CameraViewer = {
    subscribe: (listener) => {
      if (options.full === true) throw new CameraError('Too many camera viewers; close another one first.');
      viewers.add(listener);
      listener(PICTURE);
      return () => { viewers.delete(listener); unsubscribed += 1; };
    },
    snapshot: options.snapshot ?? (async () => ({ jpeg: PICTURE, capturedAt: '2026-12-18T10:00:00.000Z' })),
  };
  return { camera, viewers, unsubscribed: () => unsubscribed, push: (frame: Buffer) => { for (const viewer of [...viewers]) viewer(frame); } };
}

test('get_camera_snapshot returns the picture as image content, and explains when there is none', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'bambu-live-camera-'));
  const { runtime, watcher } = await runtimeRig(workDir);
  const cameras = new Map<string, CameraViewer>([['p3c', fakeCamera().camera]]);
  const server = createLiveServer({ ...runtime, cameras });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'camera-test', version: '1.0.0' });
  await server.connect(serverSide);
  await client.connect(clientSide);
  try {
    const picture = await client.callTool({ name: 'get_camera_snapshot', arguments: { printerId: 'p3c' } });
    const content = picture.content as { type: string; data?: string; mimeType?: string; text?: string }[];
    assert.equal(content[0]!.type, 'image');
    assert.equal(content[0]!.mimeType, 'image/jpeg');
    assert.deepEqual(Buffer.from(content[0]!.data!, 'base64'), PICTURE);
    assert.deepEqual(structured(picture), { result: { printerId: 'p3c', capturedAt: '2026-12-18T10:00:00.000Z', bytes: PICTURE.length } });
    assert.equal(structured(await client.callTool({ name: 'get_camera_snapshot', arguments: { printerId: 'zz' } })).code, 'PRINTER_NOT_FOUND');
    cameras.delete('p3c');
    assert.match(String(structured(await client.callTool({ name: 'get_camera_snapshot', arguments: { printerId: 'p3c' } })).message), /no camera configured/);
    cameras.set('p3c', fakeCamera({ snapshot: async () => { throw new CameraError('The camera stopped sending pictures.'); } }).camera);
    assert.deepEqual(structured(await client.callTool({ name: 'get_camera_snapshot', arguments: { printerId: 'p3c' } })), { code: 'LIVE_UNAVAILABLE', message: 'The camera stopped sending pictures.' });
    cameras.set('p3c', fakeCamera({ snapshot: async () => { throw new Error('SECRET internal'); } }).camera);
    assert.deepEqual(structured(await client.callTool({ name: 'get_camera_snapshot', arguments: { printerId: 'p3c' } })), { code: 'INTERNAL_ERROR', message: 'The operation failed.' });
  } finally {
    watcher.close();
    await client.close();
    await server.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

test('HTTP camera routes: token in the path, private headers, viewer page, snapshot and errors', async () => {
  const good = fakeCamera();
  const cameras: Record<string, CameraViewer> = {
    p3c: good.camera,
    slow: fakeCamera({ snapshot: async () => { throw new CameraError('No picture arrived in time.'); } }).camera,
    odd: fakeCamera({ snapshot: () => Promise.reject('not an error') }).camera,
  };
  const endpoint = createHttpEndpoint({ token: HTTP_TOKEN, createServer: () => { throw new Error('not used'); }, camera: (id) => cameras[id] ?? null });
  try {
    const page = await call(endpoint.listener, { url: `/camera/${HTTP_TOKEN}/p3c`, method: 'GET' });
    assert.equal(page.status, 200);
    assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(page.headers['cache-control'], 'no-store');
    assert.equal(page.headers['referrer-policy'], 'no-referrer');
    assert.equal(page.headers['x-frame-options'], 'DENY');
    const nonce = /script-src 'nonce-([A-Za-z0-9+/=]+)'/.exec(page.headers['content-security-policy']!)![1]!;
    assert.match(page.headers['content-security-policy']!, /default-src 'none'; img-src 'self'/);
    assert.ok(page.text().includes(`<script nonce="${nonce}">`));
    assert.ok(page.text().includes(JSON.stringify(`/camera/${HTTP_TOKEN}/p3c/snapshot.jpg`)));
    const snapshot = await call(endpoint.listener, { url: `/camera/${HTTP_TOKEN}/p3c/snapshot.jpg?t=1`, method: 'GET' });
    assert.equal(snapshot.status, 200);
    assert.equal(snapshot.headers['content-type'], 'image/jpeg');
    assert.equal(snapshot.headers['x-captured-at'], '2026-12-18T10:00:00.000Z');
    assert.deepEqual(Buffer.concat(snapshot.chunks), PICTURE);
    const cases: [Parameters<typeof fakeRequest>[0], number, RegExp][] = [
      [{ url: '/camera/short', method: 'GET' }, 404, /Not found/],
      [{ url: `/camera/wrong-token/p3c`, method: 'GET' }, 401, /Unauthorized/],
      [{ url: `/camera/${HTTP_TOKEN}/p3c`, method: 'POST' }, 405, /Only GET/],
      [{ url: `/camera/${HTTP_TOKEN}/missing`, method: 'GET' }, 404, /No camera/],
      [{ url: `/camera/${HTTP_TOKEN}/slow/snapshot.jpg`, method: 'GET' }, 503, /No picture arrived in time/],
      [{ url: `/camera/${HTTP_TOKEN}/odd/snapshot.jpg`, method: 'GET' }, 503, /No picture\./],
    ];
    for (const [request, status, pattern] of cases) {
      const response = await call(endpoint.listener, request);
      assert.equal(response.status, status, request.url);
      assert.match(response.text(), pattern);
      assert.equal(response.text().includes(HTTP_TOKEN), false);
    }
    const noCameras = createHttpEndpoint({ token: HTTP_TOKEN, createServer: () => { throw new Error('not used'); } });
    assert.equal((await call(noCameras.listener, { url: `/camera/${HTTP_TOKEN}/p3c`, method: 'GET' })).status, 404, 'without cameras the routes do not exist');
    await noCameras.close();
  } finally {
    await endpoint.close();
  }
});

test('HTTP camera stream: MJPEG parts, frames skipped under backpressure, viewer released on close or time limit', async () => {
  const live = fakeCamera();
  const endpoint = createHttpEndpoint({ token: HTTP_TOKEN, createServer: () => { throw new Error('not used'); }, camera: (id) => (id === 'full' ? fakeCamera({ full: true }).camera : live.camera), streamMaxMs: 60_000 });
  const short = createHttpEndpoint({ token: HTTP_TOKEN, createServer: () => { throw new Error('not used'); }, camera: () => live.camera, streamMaxMs: 5 });
  try {
    const response = new FakeResponse();
    endpoint.listener(fakeRequest({ url: `/camera/${HTTP_TOKEN}/p3c/stream`, method: 'GET' }) as never, response as never);
    await ticks();
    assert.equal(response.status, 200);
    assert.equal(response.headers['content-type'], 'multipart/x-mixed-replace; boundary=frame');
    const part = (frame: Buffer) => Buffer.concat([Buffer.from(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.length}\r\n\r\n`), frame, Buffer.from('\r\n')]);
    assert.deepEqual(response.chunks, [part(PICTURE)], 'the latest frame is sent first');
    response.backpressure = true;
    const second = Buffer.from([0xff, 0xd8, 9, 0xff, 0xd9]);
    live.push(second);
    live.push(PICTURE);
    assert.equal(response.chunks.length, 2, 'a frame is skipped while the client is slow');
    await tick();
    response.backpressure = false;
    live.push(PICTURE);
    assert.equal(response.chunks.length, 3);
    response.emit('close');
    assert.equal(live.viewers.size, 0);
    assert.equal(live.unsubscribed(), 1);
    response.emit('close');
    assert.equal(live.unsubscribed(), 1, 'released once');
    live.push(PICTURE);
    assert.equal(response.chunks.length, 3);

    const limited = new FakeResponse();
    short.listener(fakeRequest({ url: `/camera/${HTTP_TOKEN}/p3c/stream`, method: 'GET' }) as never, limited as never);
    await limited.done;
    assert.equal(live.viewers.size, 0, 'the time limit ends the stream and frees the viewer');

    const full = await call(endpoint.listener, { url: `/camera/${HTTP_TOKEN}/full/stream`, method: 'GET' });
    assert.equal(full.status, 503);
    assert.match(full.text(), /Too many camera viewers/);
  } finally {
    await endpoint.close();
    await short.close();
  }
});

test('HTTP: MCP requests are capped and a client that disconnects mid-stream releases its slot', { timeout: 20_000 }, async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'bambu-live-cap-'));
  const { runtime, watcher } = await runtimeRig(workDir);
  const endpoint = createHttpEndpoint({ token: HTTP_TOKEN, createServer: () => createLiveServer(runtime), maxConcurrent: 1 });
  try {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    async function* slowBody() {
      await gate;
      yield Buffer.from('{not json');
    }
    const first = new FakeResponse();
    endpoint.listener(Object.assign(Readable.from(slowBody()), { url: `/mcp/${HTTP_TOKEN}`, method: 'POST', headers: {} }) as never, first as never);
    await tick();
    const busy = await call(endpoint.listener, { url: `/mcp/${HTTP_TOKEN}`, body: '{}' });
    assert.equal(busy.status, 503);
    release();
    await first.done;
    assert.equal(first.status, 400);
    await tick();
    const initialize = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    const gone = new FakeResponse();
    gone.write = function write(this: FakeResponse, chunk: Uint8Array): boolean {
      this.chunks.push(Buffer.from(chunk));
      setImmediate(() => { this.destroy(); this.emit('close'); });
      return false;
    };
    await call(endpoint.listener, { url: `/mcp/${HTTP_TOKEN}`, headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: initialize }, gone);
    for (let index = 0; index < 10; index += 1) await tick();
    const after = await call(endpoint.listener, { url: `/mcp/${HTTP_TOKEN}`, body: '{bad' });
    assert.equal(after.status, 400, 'the disconnected request did not keep its slot');
  } finally {
    watcher.close();
    await endpoint.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

test('HTTP: pause, stop and status calls are never refused by the cap; heavy calls and large bodies are', { timeout: 20_000 }, async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'bambu-live-light-'));
  const { runtime, watcher } = await runtimeRig(workDir);
  const endpoint = createHttpEndpoint({ token: HTTP_TOKEN, createServer: () => createLiveServer(runtime), maxConcurrent: 1 });
  const url = `/mcp/${HTTP_TOKEN}`;
  const sized = (body: string) => ({ 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'content-length': String(Buffer.byteLength(body)) });
  const rpc = (id: number, name: string) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: { printerId: 'p3c' } } });
  try {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    async function* slowBody() {
      await gate;
      yield Buffer.from('{not json');
    }
    const holder = new FakeResponse();
    endpoint.listener(Object.assign(Readable.from(slowBody()), { url, method: 'POST', headers: {} }) as never, holder as never);
    await tick();
    for (const name of ['stop_print', 'pause_print', 'get_printer_status']) {
      const body = JSON.stringify(rpc(1, name));
      const light = await call(endpoint.listener, { url, headers: sized(body), body });
      assert.equal(light.status, 200, `${name} got through while the only slot was taken`);
      assert.match(light.text(), /"jsonrpc":"2\.0"/);
    }
    const heavy = JSON.stringify(rpc(2, 'get_camera_snapshot'));
    assert.equal((await call(endpoint.listener, { url, headers: sized(heavy), body: heavy })).status, 503);
    const batch = JSON.stringify([rpc(3, 'stop_print'), rpc(4, 'submit_model')]);
    assert.equal((await call(endpoint.listener, { url, headers: sized(batch), body: batch })).status, 503, 'a batch with a heavy call is heavy');
    assert.equal((await call(endpoint.listener, { url, headers: { 'content-length': String(SMALL_BODY_BYTES + 1) }, body: '{}' })).status, 503, 'a large body needs a slot before it is read');
    const oversized = await call(endpoint.listener, { url, headers: { 'content-length': '2' }, body: Buffer.alloc(SMALL_BODY_BYTES + 1, 0x20) });
    assert.equal(oversized.status, 413, 'a body longer than its small Content-Length is refused');
    release();
    await holder.done;
    assert.equal(holder.status, 400);
    await tick();
    const snapshot = await call(endpoint.listener, { url, headers: sized(heavy), body: heavy });
    assert.equal(snapshot.status, 200, 'the slot is free again once the holder finished');
    assert.match(snapshot.text(), /no camera configured/);
  } finally {
    watcher.close();
    await endpoint.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

test('the heavy-request check reads single messages and batches', () => {
  assert.equal(isHeavyRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'confirm_print_action' } }), true);
  assert.equal(isHeavyRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'stop_print' } }), false);
  assert.equal(isHeavyRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 7 } }), false);
  assert.equal(isHeavyRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: null }), false);
  assert.equal(isHeavyRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { name: 'submit_model' } }), false);
  assert.equal(isHeavyRequest([null, 'x', { method: 'tools/call', params: { name: 'prepare_print' } }]), true);
  assert.equal(isHeavyRequest(null), false);
  assert.equal([...HEAVY_TOOLS].sort().join(','), 'confirm_print_action,get_camera_snapshot,prepare_print,prepare_resume,submit_model');
});

class FakeNodeServer extends EventEmitter implements NodeServerLike {
  requestTimeout = 0;
  listened: [number, string][] = [];
  closed = 0;
  connectionsClosed = 0;
  failWith: Error | null = null;
  port: unknown = { port: 43_210 };
  constructor(readonly listener: RequestListener) { super(); }
  listen(port: number, host: string, callback: () => void): this {
    this.listened.push([port, host]);
    if (this.failWith !== null) setImmediate(() => { this.emit('error', this.failWith); });
    else setImmediate(callback);
    return this;
  }
  address(): unknown { return this.port; }
  close(callback: () => void): this { this.closed += 1; setImmediate(callback); return this; }
  closeAllConnections(): void { this.connectionsClosed += 1; }
}

test('startHttpServer listens on the configured loopback address and closes cleanly', async () => {
  const servers: FakeNodeServer[] = [];
  const factory = (listener: RequestListener) => { const server = new FakeNodeServer(listener); servers.push(server); return server; };
  const running = await startHttpServer({ host: '127.0.0.1', port: 0, token: HTTP_TOKEN, createServer: () => { throw new Error('unused'); } }, factory);
  assert.equal(running.url, 'http://127.0.0.1:43210/mcp');
  assert.equal(running.url.includes(HTTP_TOKEN), false, 'the printed URL never carries the token');
  assert.deepEqual(servers[0]!.listened, [[0, '127.0.0.1']]);
  assert.equal(servers[0]!.requestTimeout, 600_000);
  await running.close();
  assert.equal(servers[0]!.closed, 1);
  assert.equal(servers[0]!.connectionsClosed, 1);
  const ipv6 = await startHttpServer({ host: '::1', port: 8787, token: HTTP_TOKEN, createServer: () => { throw new Error('unused'); } }, (listener) => {
    const server = new FakeNodeServer(listener);
    server.port = 'pipe-name';
    return server;
  });
  assert.equal(ipv6.url, 'http://[::1]:8787/mcp');
  await ipv6.close();
  await assert.rejects(startHttpServer({ host: '127.0.0.1', port: 8787, token: HTTP_TOKEN, createServer: () => { throw new Error('unused'); } }, (listener) => {
    const server = new FakeNodeServer(listener);
    server.failWith = Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' });
    return server;
  }), /EADDRINUSE/);
});

test('createLiveApp wires links, notifications and print control, and closes them', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'bambu-live-app-'));
  const recorder = pipeRecorder();
  const sent: string[] = [];
  try {
    const app = createLiveApp(appConfig(workDir), {
      pipeFactory: recorder.factory,
      fetch: async (_url, init) => { sent.push(init.body); return { ok: true }; },
      run: async () => undefined,
      ftpFactory: () => { throw new Error('unused'); },
    });
    assert.equal(recorder.pipes.length, 1, 'links start at once');
    const pipe = recorder.pipes[0]!;
    pipe.handlers.secure();
    await ticks();
    pipe.handlers.data(connack());
    await ticks();
    pipe.handlers.data(suback());
    await ticks();
    assert.equal(app.runtime.printers[0]!.link.snapshot().connection, 'online');
    assert.equal(app.runtime.models.list().length, 0);
    assert.deepEqual(app.runtime.watcher.events(), []);
    // The owner's stop reaches the watcher, so the FAILED state that follows is not an alarm.
    const report = (state: string) => publish(REPORT_TOPIC, Buffer.from(JSON.stringify({ print: { command: 'push_status', gcode_state: state, subtask_name: 'vase' } })));
    pipe.handlers.data(report('RUNNING'));
    await ticks();
    const stopping = app.runtime.coordinator.stop('p3c');
    const request = publishedJson(pipe.written.at(-1)!).print!;
    assert.equal(request.command, 'stop');
    pipe.handlers.data(publish(REPORT_TOPIC, Buffer.from(JSON.stringify({ print: { command: 'stop', sequence_id: request.sequence_id, result: 'success' } }))));
    pipe.handlers.data(report('FAILED'));
    await ticks();
    assert.equal((await stopping).state, 'failed');
    assert.deepEqual(app.runtime.watcher.events().map((event) => event.title), ['p3c: print stopped']);
    await app.close();
    assert.equal(app.runtime.printers[0]!.link.snapshot().connection, 'stopped');
    const agentApp = createLiveApp(appConfig(workDir, { confirmation: 'agent', notify: { events: [], offlineAlertSeconds: 60, language: 'th' } }), { pipeFactory: recorder.factory });
    await agentApp.close();
    assert.equal(recorder.pipes.length, 2);
    const proxies: string[] = [];
    const cameraApp = createLiveApp(appConfig(workDir, {
      printers: [
        printerConfig({ id: 'p1s', model: 'P1S', camera: { source: 'jpeg', fps: 2, width: 1280 } }),
        printerConfig({ id: 'h3c', model: 'H3C', camera: { source: 'rtsps', fps: 2, width: 1280 } }),
        printerConfig({ id: 'p3c' }),
      ],
      ffmpeg: { command: '/opt/homebrew/bin/ffmpeg', args: [], timeoutSeconds: 600 },
    }), {
      pipeFactory: recorder.factory,
      startProxy: async (target) => { proxies.push(`${target.serverName}:${target.port}`); throw new Error('no proxy in tests'); },
      spawn: () => { throw new Error('not reached'); },
    });
    assert.deepEqual([...cameraApp.runtime.cameras.keys()], ['p1s', 'h3c'], 'only printers with a camera section get one');
    const before = recorder.pipes.length;
    const jpegPicture = cameraApp.runtime.cameras.get('p1s')!.snapshot(5_000);
    assert.equal(recorder.pipes.length, before + 1);
    assert.equal(recorder.pipes.at(-1)!.target.port, 6000);
    const rtspsPicture = cameraApp.runtime.cameras.get('h3c')!.snapshot(5_000);
    await assert.rejects(rtspsPicture, /Could not connect to the printer camera/);
    assert.equal(proxies.length, 1);
    assert.match(proxies[0]!, /:322$/);
    await cameraApp.close();
    await assert.rejects(jpegPicture, /The camera is closed/);
    await assert.rejects(cameraApp.runtime.cameras.get('h3c')!.snapshot(), /closed/);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});
