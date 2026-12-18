import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { CONFIG_ENV } from '../src/bambu-config.js';
import type { AppConfig, ConfigIo } from '../src/bambu-config.js';
import { defaultRuntime, runCli } from '../src/cli.js';
import type { CliRuntime, PrintersRuntime } from '../src/cli.js';
import type { HttpOptions } from '../src/http-server.js';
import type { LiveApp } from '../src/live-app.js';
import { ModelStore } from '../src/model-store.js';
import { PrintCoordinator } from '../src/print-coordinator.js';
import { PrintWatcher } from '../src/print-watcher.js';
import { FakeLink, HTTP_TOKEN, P_CA, P_CODE, P_HOST, P_SERIAL, manualTime, printerConfig, tick } from './printer-helpers.js';

const CONFIG_PATH = '/config/bambu.json';

function configText(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    printers: [{ id: 'p3c', model: 'P3C', host: P_HOST, serial: P_SERIAL, accessCode: P_CODE, caFile: '/config/printer.cer' }],
    confirmation: 'agent',
    ...extra,
  });
}

/** Over HTTP a print must need the owner's code, so these configs use notification-code. */
function httpConfig(http: Record<string, unknown>): string {
  return configText({ confirmation: 'notification-code', notify: { ntfy: { topic: 'synthetic_topic_123' } }, http });
}

const FAKE_CAMERA = { subscribe: () => () => undefined, snapshot: async () => ({ jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), capturedAt: '2026-12-18T00:00:00.000Z' }) };

function fakeApp(state: { closes: number; closeThrows: boolean }): LiveApp {
  const link = new FakeLink();
  const time = manualTime();
  const printers = [{ config: printerConfig(), link }];
  const models = new ModelStore({ workDir: '/nonexistent-work-dir', slicer: null, openscad: null });
  return {
    runtime: {
      printers,
      models,
      coordinator: new PrintCoordinator({ printers, models, notifier: null, confirmation: 'agent' }),
      watcher: new PrintWatcher([link], { notifier: null, now: time.now, schedule: time.schedule }),
      cameras: new Map([['p3c', FAKE_CAMERA]]),
    },
    close: async () => {
      state.closes += 1;
      if (state.closeThrows) throw new Error('SECRET close failure');
    },
  };
}

function rig(options: { env?: Record<string, string | undefined>; config?: string; omitPrinters?: boolean; ioEnvThrows?: boolean; httpThrows?: boolean; closeThrows?: boolean; offSignalThrows?: boolean; transportThrows?: boolean } = {}) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exitCodes: number[] = [];
  const signals = new Map<string, () => void>();
  const configs: AppConfig[] = [];
  const httpOptions: HttpOptions[] = [];
  const appState = { closes: 0, closeThrows: options.closeThrows === true };
  const http = { closes: 0 };
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const io: ConfigIo = {
    readFile: (path) => (path === CONFIG_PATH ? options.config ?? configText() : P_CA),
    mode: () => 0o600,
    get env(): Record<string, string | undefined> {
      if (options.ioEnvThrows === true) throw new TypeError('env unavailable');
      return { HTTP_TOKEN_ENV: HTTP_TOKEN };
    },
    home: '/home/owner',
  };
  const printers: PrintersRuntime = {
    env: options.env ?? { [CONFIG_ENV]: CONFIG_PATH },
    io,
    createApp: (config) => { configs.push(config); return fakeApp(appState); },
    startHttp: async (given) => {
      httpOptions.push(given);
      if (options.httpThrows === true) throw new Error('listen EADDRINUSE');
      return { url: `http://${given.host}:${given.port}/mcp`, close: async () => { http.closes += 1; } };
    },
  };
  const runtime: CliRuntime = {
    stdout: (text) => { stdout.push(text); },
    stderr: (text) => { stderr.push(text); },
    onSignal: (signal, handler) => { signals.set(signal, handler); },
    offSignal: (signal) => {
      if (options.offSignalThrows === true) throw new Error('off failed');
      signals.delete(signal);
    },
    setExitCode: (code) => { exitCodes.push(code); },
    createTransport: () => {
      if (options.transportThrows === true) throw new Error('SECRET transport failure');
      return serverSide as never;
    },
    createServer: () => { throw new Error('the mock server is not used with --printers'); },
    ...(options.omitPrinters === true ? {} : { printers }),
  };
  return { runtime, stdout, stderr, exitCodes, signals, configs, httpOptions, appState, http, clientSide };
}

test('--printers accepts only --http; --http needs --printers', async () => {
  for (const args of [['--printers', '--enable-mock-controls'], ['--printers', '--enable-x2d-lan-readonly'], ['--printers', '--help']]) {
    const r = rig();
    assert.equal(await runCli(args, r.runtime), args.includes('--help') ? 0 : 2, args.join(' '));
    if (!args.includes('--help')) assert.match(r.stderr.join(''), /only be combined with --http/);
  }
  const http = rig();
  assert.equal(await runCli(['--http'], http.runtime), 2);
  assert.match(http.stderr.join(''), /only available with --printers/);
  const unknown = rig();
  assert.equal(await runCli(['--printers=x'], unknown.runtime), 2);
  assert.match(unknown.stderr.join(''), /Unsupported option.*Hardware transport is unavailable/);
});

test('configuration problems exit 2 with a short message and start nothing', async () => {
  const cases: { options: Parameters<typeof rig>[0]; args?: string[]; pattern: RegExp }[] = [
    { options: { omitPrinters: true }, pattern: /Real printer support is unavailable/ },
    { options: { env: {} }, pattern: new RegExp(`Set ${CONFIG_ENV}`) },
    { options: { env: { [CONFIG_ENV]: '' } }, pattern: new RegExp(`Set ${CONFIG_ENV}`) },
    { options: { config: '{broken' }, pattern: /not valid JSON/ },
    { options: { config: configText({ printers: [{ id: 'p3c', model: 'P3C', host: P_HOST, serial: P_SERIAL, accessCodeEnv: 'CODE_ENV', caFile: '/c.cer' }] }), ioEnvThrows: true }, pattern: /^The printer config could not be loaded\.\n$/ },
    { options: {}, args: ['--printers', '--http'], pattern: /needs an "http" section/ },
    { options: { config: configText({ http: { token: HTTP_TOKEN } }) }, args: ['--printers', '--http'], pattern: /--http requires "confirmation": "notification-code"/ },
  ];
  for (const { options, args, pattern } of cases) {
    const r = rig(options);
    assert.equal(await runCli(args ?? ['--printers'], r.runtime), 2, String(pattern));
    assert.match(r.stderr.join(''), pattern);
    assert.equal(r.stderr.join('').includes(P_CODE), false);
    assert.deepEqual(r.configs, [], 'no app was created');
    assert.deepEqual(r.stdout, []);
  }
});

test('stdio mode serves the printer tools and shuts down when the client goes away', { timeout: 15_000 }, async () => {
  const r = rig();
  assert.equal(await runCli(['--printers'], r.runtime), 0);
  assert.equal(r.configs.length, 1);
  assert.equal(r.configs[0]!.printers[0]!.id, 'p3c');
  assert.deepEqual([...r.signals.keys()].sort(), ['SIGINT', 'SIGTERM']);
  const client = new Client({ name: 'stdio-agent', version: '1.0.0' });
  await client.connect(r.clientSide);
  assert.ok((await client.listTools()).tools.some((tool) => tool.name === 'prepare_print'));
  await client.close();
  for (let index = 0; index < 5; index += 1) await tick();
  assert.equal(r.appState.closes, 1);
  assert.equal(r.signals.size, 0, 'signal handlers are removed');
  assert.deepEqual(r.stdout, [], 'stdout stays reserved for MCP');
});

test('http mode starts on the configured loopback port, never prints the token, and stops on a signal', async () => {
  const r = rig({ config: httpConfig({ tokenEnv: 'HTTP_TOKEN_ENV', port: 9_100 }) });
  assert.equal(await runCli(['--printers', '--http'], r.runtime), 0);
  assert.equal(r.httpOptions.length, 1);
  const options = r.httpOptions[0]!;
  assert.equal(options.host, '127.0.0.1');
  assert.equal(options.port, 9_100);
  assert.equal(options.token, HTTP_TOKEN);
  assert.equal(options.createServer().isConnected(), false, 'each request gets a fresh live server');
  assert.equal(options.camera?.('p3c'), FAKE_CAMERA);
  assert.equal(options.camera?.('other'), null);
  options.onError?.('An HTTP request failed.');
  const log = r.stderr.join('');
  assert.match(log, /Serving 1 printer\(s\) over MCP HTTP at http:\/\/127\.0\.0\.1:9100\/mcp/);
  assert.match(log, /Camera pages: \/camera\/<token>\/<printerId>/);
  assert.match(log, /An HTTP request failed\./);
  assert.equal(log.includes(HTTP_TOKEN), false);
  r.signals.get('SIGTERM')!();
  for (let index = 0; index < 3; index += 1) await tick();
  assert.equal(r.http.closes, 1);
  assert.equal(r.appState.closes, 1);
  r.signals.get('SIGINT')?.();
  assert.equal(r.appState.closes, 1, 'shutdown runs once');
});

test('startup and shutdown failures are reported without detail', async () => {
  const httpFails = rig({ config: httpConfig({ token: HTTP_TOKEN }), httpThrows: true });
  assert.equal(await runCli(['--printers', '--http'], httpFails.runtime), 1);
  assert.match(httpFails.stderr.join(''), /HTTP startup failed/);
  assert.doesNotMatch(httpFails.stderr.join(''), /EADDRINUSE/);
  assert.equal(httpFails.appState.closes, 1, 'the app is closed after a failed start');
  const stdioFails = rig({ transportThrows: true });
  assert.equal(await runCli(['--printers'], stdioFails.runtime), 1);
  assert.match(stdioFails.stderr.join(''), /MCP stdio startup failed/);
  assert.doesNotMatch(stdioFails.stderr.join(''), /SECRET/);
  const closeFails = rig({ config: httpConfig({ token: HTTP_TOKEN }), closeThrows: true, offSignalThrows: true });
  assert.equal(await runCli(['--printers', '--http'], closeFails.runtime), 0);
  closeFails.signals.get('SIGINT')!();
  for (let index = 0; index < 3; index += 1) await tick();
  assert.match(closeFails.stderr.join(''), /Shutdown did not complete cleanly/);
  assert.deepEqual(closeFails.exitCodes, [1]);
});

test('the default runtime reads printers from the process environment', () => {
  assert.ok(defaultRuntime.printers !== undefined);
  assert.equal(defaultRuntime.printers.env, process.env);
  assert.equal(typeof defaultRuntime.printers.createApp, 'function');
  assert.equal(typeof defaultRuntime.printers.startHttp, 'function');
  assert.equal(typeof defaultRuntime.printers.io.readFile, 'function');
});
