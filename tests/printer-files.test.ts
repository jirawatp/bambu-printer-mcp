import assert from 'node:assert/strict';
import test from 'node:test';
import { FTPS_PORT, UploadError, uploadToPrinter } from '../src/bambu-ftps.js';
import type { FtpClientLike } from '../src/bambu-ftps.js';
import { Notifier } from '../src/notifier.js';
import type { FetchLike, Notification } from '../src/notifier.js';
import { ArchiveError, inspectSlicedFile, listZipEntries, readZipEntry } from '../src/three-mf.js';
import { P_CA, P_CODE, P_HOST, P_SERIAL, makeZip, sliceInfo, slicedArchive } from './printer-helpers.js';

const target = { host: P_HOST, serial: P_SERIAL, accessCode: P_CODE, caPem: P_CA };

function fakeFtp(fail: 'access' | 'ensureDir' | 'upload' | 'close' | null = null) {
  const calls: unknown[][] = [];
  const timeouts: number[] = [];
  const client: FtpClientLike = {
    access: async (options) => { calls.push(['access', options]); if (fail === 'access') throw new Error(`530 Login incorrect ${P_HOST}`); },
    ensureDir: async (path) => { calls.push(['ensureDir', path]); if (fail === 'ensureDir') throw new Error('550'); },
    uploadFrom: async (source, remote) => { calls.push(['uploadFrom', source, remote]); if (fail === 'upload') throw new Error('426'); },
    close: () => { calls.push(['close']); if (fail === 'close') throw new Error('close'); },
  };
  return { calls, timeouts, factory: (timeoutMs: number) => { timeouts.push(timeoutMs); return client; } };
}

test('FTPS upload uses implicit TLS on 990 with the vendor CA and serial, then closes', async () => {
  const ftp = fakeFtp();
  assert.equal(await uploadToPrinter(target, '/work/a.gcode.3mf', '/', 'a.gcode.3mf', ftp.factory), '/a.gcode.3mf');
  assert.deepEqual(ftp.timeouts, [120_000]);
  assert.deepEqual(ftp.calls, [
    ['access', {
      host: P_HOST, port: FTPS_PORT, user: 'bblp', password: P_CODE, secure: 'implicit',
      secureOptions: { servername: P_SERIAL, ca: [P_CA], rejectUnauthorized: true, minVersion: 'TLSv1.2' },
    }],
    ['uploadFrom', '/work/a.gcode.3mf', '/a.gcode.3mf'],
    ['close'],
  ]);
});

test('a sub-directory is created first; trailing slashes are trimmed', async () => {
  const ftp = fakeFtp('close');
  assert.equal(await uploadToPrinter(target, '/w/b.3mf', '/cache//', 'b.gcode.3mf', ftp.factory, 5_000), '/cache/b.gcode.3mf');
  assert.deepEqual(ftp.calls.map((call) => call[0]), ['access', 'ensureDir', 'uploadFrom', 'close']);
  assert.deepEqual(ftp.calls[1], ['ensureDir', '/cache']);
});

test('upload failures become one generic error without server text, and bad names are refused', async () => {
  for (const fail of ['access', 'ensureDir', 'upload'] as const) {
    const ftp = fakeFtp(fail);
    await assert.rejects(uploadToPrinter(target, '/w/c.3mf', '/sub', 'c.gcode.3mf', ftp.factory), (error: unknown) => {
      assert.ok(error instanceof UploadError);
      assert.equal(error.message.includes(P_HOST), false);
      assert.match(error.message, /port 990/);
      return true;
    });
    assert.equal(ftp.calls.at(-1)?.[0], 'close', fail);
  }
  for (const name of ['../x.3mf', '.hidden', 'a/b.3mf', '', 'x'.repeat(97)]) {
    await assert.rejects(uploadToPrinter(target, '/w/c.3mf', '/', name, fakeFtp().factory), UploadError, name);
  }
});

test('a sliced 3MF lists its plates, target printer id and nozzle', () => {
  const info = inspectSlicedFile(slicedArchive([3, 1, 2]));
  assert.deepEqual(info, { plates: [1, 2, 3], printerModelId: 'N7', nozzleDiameters: '0.4' });
  assert.deepEqual(inspectSlicedFile(slicedArchive([1], null)), { plates: [1], printerModelId: null, nozzleDiameters: null });
  const stored = makeZip([{ name: 'Metadata/plate_1.gcode', data: 'G28' }, { name: 'Metadata/slice_info.config', data: sliceInfo('C12') }]);
  assert.equal(inspectSlicedFile(stored).printerModelId, 'C12');
});

test('an unsliced or broken archive is refused with a clear reason', () => {
  assert.throws(() => inspectSlicedFile(makeZip([{ name: '3D/3dmodel.model', data: '<model/>' }])), /not sliced/);
  assert.throws(() => inspectSlicedFile(Buffer.from('plain text, not a zip archive at all')), ArchiveError);
  assert.throws(() => listZipEntries(Buffer.alloc(10)), ArchiveError);
  const zip = makeZip([{ name: 'Metadata/plate_1.gcode', data: 'G28' }]);
  const badDirectory = Buffer.from(zip);
  badDirectory.writeUInt32LE(0, badDirectory.length - 22 - 46 - 'Metadata/plate_1.gcode'.length);
  assert.throws(() => listZipEntries(badDirectory), /central directory/);
  const badName = Buffer.from(zip);
  badName.writeUInt16LE(60_000, badName.length - 22 - 46 - 'Metadata/plate_1.gcode'.length + 28);
  assert.throws(() => listZipEntries(badName), /central directory/);
});

test('entry reads are bounded and checked; unreadable metadata is ignored', () => {
  const zip = makeZip([{ name: 'a', data: 'hello' }, { name: 'b', data: 'x'.repeat(5_000), deflate: true }]);
  const [a, b] = listZipEntries(zip) as [ReturnType<typeof listZipEntries>[number], ReturnType<typeof listZipEntries>[number]];
  assert.equal(readZipEntry(zip, a).toString(), 'hello');
  assert.equal(readZipEntry(zip, b).toString(), 'x'.repeat(5_000));
  assert.throws(() => readZipEntry(zip, b, 100), /too large/);
  assert.throws(() => readZipEntry(zip, { ...b, size: 10, compressedSize: 0xffff_ffff }), /too large/);
  assert.throws(() => readZipEntry(zip, { ...a, localOffset: zip.length - 4 }), /local header/);
  assert.throws(() => readZipEntry(zip, { ...a, compressedSize: zip.length }), /Truncated/);
  assert.throws(() => readZipEntry(zip, { ...a, method: 12 }), /Unsupported/);
  assert.throws(() => readZipEntry(zip, { ...a, method: 8 }), /decompressed/);
  const corruptInfo = makeZip([{ name: 'Metadata/plate_1.gcode', data: 'G28' }, { name: 'Metadata/slice_info.config', data: sliceInfo() }]);
  const entries = listZipEntries(corruptInfo);
  const info = entries.find((entry) => entry.name === 'Metadata/slice_info.config')!;
  corruptInfo.writeUInt16LE(99, info.localOffset + 8);
  const central = corruptInfo.length - 22 - (46 + 'Metadata/slice_info.config'.length);
  corruptInfo.writeUInt16LE(99, central + 10);
  assert.deepEqual(inspectSlicedFile(corruptInfo), { plates: [1], printerModelId: null, nozzleDiameters: null });
});

const notification: Notification = { event: 'finished', printerId: 'p3c', title: 'p3c: print finished', message: 'done', priority: 'high', tags: ['white_check_mark'] };

function recordingFetch(responses: (boolean | Error)[]) {
  const calls: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) as Record<string, unknown> });
    assert.equal(init.method, 'POST');
    assert.ok(init.signal instanceof AbortSignal);
    const next = responses.shift() ?? true;
    if (next instanceof Error) throw next;
    return { ok: next };
  };
  return { calls, fetchImpl };
}

test('ntfy notifications use JSON publish with mapped priority and an optional token', async () => {
  const fetch = recordingFetch([true]);
  const notifier = new Notifier({ ntfy: { server: 'https://ntfy.example.invalid/', topic: 'synthetic_topic_123', token: 'tk' }, events: ['finished'], offlineAlertSeconds: 120, language: 'en' }, fetch.fetchImpl);
  assert.equal(notifier.configured, true);
  assert.equal(await notifier.send(notification), true);
  assert.deepEqual(fetch.calls, [{
    url: 'https://ntfy.example.invalid',
    headers: { 'content-type': 'application/json', authorization: 'Bearer tk' },
    body: { topic: 'synthetic_topic_123', title: 'p3c: print finished', message: 'done', priority: 4, tags: ['white_check_mark'] },
  }]);
  assert.equal(notifier.wants('finished'), true);
  assert.equal(notifier.wants('started'), false);
  assert.equal(notifier.wants('confirmation'), true, 'confirmation codes are always sent');
});

test('webhook delivery, partial failure and total failure', async () => {
  const fetch = recordingFetch([false, new Error('network down')]);
  const both = new Notifier({
    ntfy: { server: 'https://ntfy.example.invalid', topic: 'synthetic_topic_123' },
    webhook: { url: 'https://hooks.example.invalid/x', bearerToken: 'wh' },
    events: [], offlineAlertSeconds: 120, language: 'en',
  }, fetch.fetchImpl);
  assert.equal(await both.send({ ...notification, priority: 'low' }), false);
  assert.equal(fetch.calls[0]!.body.priority, 2);
  assert.equal(fetch.calls[0]!.headers.authorization, undefined);
  assert.equal(fetch.calls[1]!.url, 'https://hooks.example.invalid/x');
  assert.equal(fetch.calls[1]!.headers.authorization, 'Bearer wh');
  assert.equal(fetch.calls[1]!.body.event, 'finished');
  assert.match(String(fetch.calls[1]!.body.at), /^\d{4}-\d\d-\d\dT/);
  const partial = recordingFetch([false, true]);
  const notifier = new Notifier({ ntfy: { server: 'https://ntfy.example.invalid', topic: 'synthetic_topic_123' }, webhook: { url: 'https://hooks.example.invalid/x' }, events: [], offlineAlertSeconds: 120, language: 'en' }, partial.fetchImpl);
  assert.equal(await notifier.send({ ...notification, priority: 'urgent' }), true);
  assert.equal(partial.calls[0]!.body.priority, 5);
  assert.equal(partial.calls[1]!.headers.authorization, undefined);
  const none = new Notifier({ events: [], offlineAlertSeconds: 120, language: 'en' }, partial.fetchImpl);
  assert.equal(none.configured, false);
  assert.equal(await none.send(notification), false);
  assert.equal(typeof new Notifier({ events: [], offlineAlertSeconds: 120, language: 'en' }).send, 'function');
});
