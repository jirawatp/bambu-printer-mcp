import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CONFIG_ENV, DEFAULT_CA_FILE, KNOWN_MODELS, loadConfig, realConfigIo } from '../src/bambu-config.js';
import type { ConfigIo } from '../src/bambu-config.js';
import { ServiceError } from '../src/domain.js';
import { HTTP_TOKEN, P_CA, P_CODE, P_HOST, P_SERIAL } from './printer-helpers.js';

const CONFIG_PATH = '/config/bambu.json';
const CA_PATH = '/config/printer.cer';

function base(extra: Record<string, unknown> = {}, printer: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    printers: [{ id: 'p3c', model: 'P3C', host: P_HOST, serial: P_SERIAL, accessCode: P_CODE, caFile: CA_PATH, ...printer }],
    notify: { ntfy: { topic: 'synthetic_topic_123' } },
    ...extra,
  };
}

function io(config: unknown, options: { mode?: number | null; env?: Record<string, string>; files?: Record<string, string>; failMode?: boolean } = {}): ConfigIo & { reads: string[] } {
  const reads: string[] = [];
  const files: Record<string, string> = { [CONFIG_PATH]: typeof config === 'string' ? config : JSON.stringify(config), [CA_PATH]: P_CA, ...options.files };
  return {
    reads,
    readFile: (path) => {
      reads.push(path);
      const text = files[path];
      if (text === undefined) throw new Error(`missing ${path}`);
      return text;
    },
    mode: () => {
      if (options.failMode === true) throw new Error('stat failed');
      return options.mode === undefined ? 0o600 : options.mode;
    },
    env: options.env ?? {},
    home: '/home/owner',
  };
}

function rejects(config: unknown, pattern: RegExp, options: Parameters<typeof io>[1] = {}): void {
  assert.throws(() => loadConfig(CONFIG_PATH, io(config, options)), (error: unknown) => {
    assert.ok(error instanceof ServiceError);
    assert.equal(error.code, 'LIVE_CONFIG_INVALID');
    assert.match(error.message, pattern);
    assert.equal(error.message.includes(P_CODE), false, 'never echoes the access code');
    assert.equal(error.message.includes(HTTP_TOKEN), false, 'never echoes the token');
    return true;
  });
}

test('a minimal config gets safe defaults', () => {
  const config = loadConfig(CONFIG_PATH, io(base()));
  assert.deepEqual(config.printers, [{
    id: 'p3c', model: 'P3C', host: P_HOST, serial: P_SERIAL, accessCode: P_CODE, caPem: P_CA, sliceModelId: null,
    uploadDir: '/', fileUrl: 'file:///sdcard/{path}',
    printDefaults: { useAms: true, amsMapping: [0], bedLeveling: true, flowCalibration: false, vibrationCalibration: false, layerInspect: false, timelapse: false },
    camera: null,
  }]);
  assert.equal(config.workDir, '/home/owner/.bambu-printer-mcp');
  assert.equal(config.confirmation, 'notification-code');
  assert.deepEqual(config.notify, {
    ntfy: { server: 'https://ntfy.sh', topic: 'synthetic_topic_123' },
    events: ['started', 'finished', 'failed', 'error', 'paused', 'offline', 'confirmation'],
    offlineAlertSeconds: 120,
    language: 'en',
  });
  assert.equal(config.slicer, null);
  assert.equal(config.openscad, null);
  assert.equal(config.http, null);
  assert.equal(config.ffmpeg, null);
});

test('secrets can come from the environment; http, tools, storage and the Studio CA default are honoured', () => {
  const files = { [DEFAULT_CA_FILE]: P_CA };
  const config = loadConfig(CONFIG_PATH, io(base({
    workDir: '~/prints',
    confirmation: 'agent',
    notify: { webhook: { url: 'https://hooks.example.invalid/x', bearerToken: 'hook-secret' }, language: 'th', events: ['finished'] },
    slicer: { command: '/usr/local/bin/slicer', args: ['--slice', '0', '--export-3mf', '{output}', '{input}'] },
    openscad: { command: '/usr/local/bin/openscad', timeoutSeconds: 60 },
    http: { tokenEnv: 'BAMBU_HTTP_TOKEN', port: 9000 },
  }, {
    accessCode: undefined, accessCodeEnv: 'P3C_CODE', caFile: undefined, sliceModelId: 'N7',
    storage: { uploadDir: '/cache', fileUrl: 'ftp://{path}' }, printDefaults: { useAms: false, amsMapping: [] },
  }), { env: { P3C_CODE: P_CODE, BAMBU_HTTP_TOKEN: HTTP_TOKEN }, files }));
  assert.equal(config.printers[0]!.accessCode, P_CODE);
  assert.equal(config.printers[0]!.caPem, P_CA);
  assert.equal(config.printers[0]!.sliceModelId, 'N7');
  assert.equal(config.printers[0]!.uploadDir, '/cache');
  assert.equal(config.printers[0]!.fileUrl, 'ftp://{path}');
  assert.equal(config.printers[0]!.printDefaults.useAms, false);
  assert.equal(config.workDir, '/home/owner/prints');
  assert.equal(config.confirmation, 'agent');
  assert.equal(config.notify.language, 'th');
  assert.deepEqual(config.slicer, { command: '/usr/local/bin/slicer', args: ['--slice', '0', '--export-3mf', '{output}', '{input}'], timeoutSeconds: 600 });
  assert.deepEqual(config.openscad, { command: '/usr/local/bin/openscad', args: [], timeoutSeconds: 60 });
  assert.deepEqual(config.http, { host: '127.0.0.1', port: 9000, token: HTTP_TOKEN });
  assert.equal(loadConfig(CONFIG_PATH, io(base({ workDir: '~', http: { token: HTTP_TOKEN, host: '::1' } }))).workDir, '/home/owner');
});

test('every known model, including the unverified P3C and H3C, is accepted', () => {
  assert.ok(KNOWN_MODELS.includes('P3C') && KNOWN_MODELS.includes('H3C'));
  for (const model of KNOWN_MODELS) {
    assert.equal(loadConfig(CONFIG_PATH, io(base({}, { model }))).printers[0]!.model, model);
  }
});

test('cameras: auto picks JPEG for A1/P1 and RTSPS (with ffmpeg) for the rest', () => {
  const jpeg = loadConfig(CONFIG_PATH, io(base({}, { model: 'P1S', camera: {} }))).printers[0]!;
  assert.deepEqual(jpeg.camera, { source: 'jpeg', fps: 2, width: 1280 });
  rejects(base({}, { model: 'P3C', camera: {} }), /printers\.0\.camera uses RTSPS.*"ffmpeg"/);
  const rtsps = loadConfig(CONFIG_PATH, io(base({ ffmpeg: { command: '/opt/homebrew/bin/ffmpeg' } }, { model: 'H3C', camera: { fps: 5, width: 640 } })));
  assert.deepEqual(rtsps.printers[0]!.camera, { source: 'rtsps', fps: 5, width: 640 });
  assert.deepEqual(rtsps.ffmpeg, { command: '/opt/homebrew/bin/ffmpeg', args: [], timeoutSeconds: 600 });
  const forced = loadConfig(CONFIG_PATH, io(base({}, { model: 'X1C', camera: { source: 'jpeg' } })));
  assert.equal(forced.printers[0]!.camera?.source, 'jpeg', 'an explicit source wins over auto');
  rejects(base({}, { camera: { fps: 30 } }), /printers\.0\.camera\.fps/);
  rejects(base({}, { camera: { source: 'http' } }), /printers\.0\.camera\.source/);
});

test('the file must be absolute, readable, private and valid JSON', () => {
  assert.throws(() => loadConfig('relative.json', io(base())), /absolute path/);
  rejects(base(), /could not be read/, { failMode: true });
  rejects(base(), /chmod 600/, { mode: 0o644 });
  rejects(base(), /chmod 600/, { mode: 0o640 });
  assert.equal(loadConfig(CONFIG_PATH, io(base(), { mode: null })).printers.length, 1, 'no POSIX mode (Windows) is accepted');
  rejects('{not json', /not valid JSON/);
  assert.throws(() => loadConfig('/elsewhere.json', io(base())), /could not be read/);
});

test('schema problems name the path, never the value', () => {
  rejects(base({ extra: true }), /\(root\)/);
  rejects({ printers: [] }, /printers/);
  rejects(base({}, { model: 'Z9' }), /printers\.0\.model/);
  rejects(base({}, { host: '8.8.8.8' }), /printers\.0\.host.*private IPv4/);
  rejects(base({}, { host: 'printer.local' }), /printers\.0\.host/);
  rejects(base({}, { serial: 'lowercase' }), /printers\.0\.serial/);
  rejects(base({}, { id: 'Bad Id' }), /printers\.0\.id/);
  rejects(base({}, { caFile: 'relative.cer' }), /printers\.0\.caFile/);
  rejects(base({}, { storage: { fileUrl: 'file:///sdcard/fixed' } }), /printers\.0\.storage\.fileUrl/);
  rejects(base({ notify: { ntfy: { topic: 'short' } } }), /notify\.ntfy\.topic/);
  rejects(base({ notify: { ntfy: { topic: 'synthetic_topic_123', server: 'http://ntfy.example.invalid' } } }), /https URL/);
  rejects(base({ notify: { webhook: { url: 'http://hooks.example.invalid' } } }), /https URL/);
  rejects(base({ http: { token: HTTP_TOKEN, host: '0.0.0.0' } }), /http\.host/);
  rejects(base({ workDir: 'relative/dir' }), /workDir/);
});

test('cross-field rules: duplicate ids, missing secrets, CA file and notifier', () => {
  rejects({ ...base(), printers: [base().printers, base().printers].flat() }, /Duplicate printer id at printers\.1\.id/);
  rejects(base({}, { accessCode: undefined }), /printers\.0 needs accessCode/);
  rejects(base({}, { accessCode: undefined, accessCodeEnv: 'UNSET_CODE' }), /printers\.0 needs accessCode/);
  rejects(base({}, { accessCode: undefined, accessCodeEnv: 'BAD_CODE' }), /printers\.0 needs accessCode/, { env: { BAD_CODE: 'has space' } });
  rejects(base({}, { caFile: '/config/missing.cer' }), /caFile could not be read/);
  rejects(base(), /not a PEM certificate/, { files: { [CA_PATH]: 'junk' } });
  rejects(base({ http: {} }), /http needs token/);
  rejects(base({ http: { tokenEnv: 'SHORT_TOKEN' } }), /http needs token/, { env: { SHORT_TOKEN: 'abc' } });
  rejects({ printers: base().printers }, /needs notify\.ntfy or notify\.webhook/);
  assert.equal(loadConfig(CONFIG_PATH, io({ printers: base().printers, confirmation: 'agent' })).notify.ntfy, undefined);
});

test('the real config reader enforces regular files and reports POSIX modes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bambu-config-'));
  try {
    const path = join(directory, 'config.json');
    await writeFile(path, JSON.stringify(base()), { mode: 0o600 });
    await chmod(path, 0o600);
    const reader = realConfigIo({ [CONFIG_ENV]: path });
    assert.equal(reader.readFile(path, 1_000), JSON.stringify(base()));
    assert.equal(reader.mode(path), process.platform === 'win32' ? null : 0o600);
    assert.equal(reader.env[CONFIG_ENV], path);
    assert.ok(reader.home.length > 0);
    assert.throws(() => reader.readFile(directory, 1_000));
    assert.equal(realConfigIo().env, process.env);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('the documented example config is valid as shipped', async () => {
  const { readFile } = await import('node:fs/promises');
  const example = await readFile(new URL('../../examples/printers.example.json', import.meta.url), 'utf8');
  const config = loadConfig(CONFIG_PATH, {
    readFile: (path) => (path === CONFIG_PATH ? example : P_CA),
    mode: () => 0o600,
    env: { P3C_ACCESS_CODE: P_CODE, BAMBU_MCP_HTTP_TOKEN: HTTP_TOKEN },
    home: '/Users/owner',
  });
  assert.equal(config.printers[0]!.model, 'P3C');
  assert.equal(config.notify.language, 'th');
  assert.deepEqual(config.http, { host: '127.0.0.1', port: 8787, token: HTTP_TOKEN });
  assert.ok(config.slicer!.args.includes('{input}') && config.slicer!.args.includes('{output}'));
});
