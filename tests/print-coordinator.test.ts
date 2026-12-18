import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { PrinterConfig } from '../src/bambu-config.js';
import type { FtpClientLike } from '../src/bambu-ftps.js';
import { LinkError } from '../src/bambu-link.js';
import { ServiceError } from '../src/domain.js';
import { ModelStore } from '../src/model-store.js';
import { Notifier } from '../src/notifier.js';
import type { FetchLike } from '../src/notifier.js';
import { PrintCoordinator } from '../src/print-coordinator.js';
import type { CoordinatorOptions } from '../src/print-coordinator.js';
import { FakeLink, P_CODE, P_HOST, printStatus, printerConfig, slicedArchive, tick } from './printer-helpers.js';

const CODE = '042137';

function notifierWith(ok = true) {
  const messages: { title: string; message: string; priority: number }[] = [];
  const fetchImpl: FetchLike = async (_url, init) => {
    messages.push(JSON.parse(init.body) as { title: string; message: string; priority: number });
    return { ok };
  };
  return { messages, notifier: new Notifier({ ntfy: { server: 'https://ntfy.example.invalid', topic: 'synthetic_topic_123' }, events: [], offlineAlertSeconds: 120, language: 'en' }, fetchImpl) };
}

async function rig(options: { config?: Partial<PrinterConfig>; link?: FakeLink; coordinator?: Partial<CoordinatorOptions>; notifyOk?: boolean } = {}) {
  const workDir = await mkdtemp(join(tmpdir(), 'bambu-coord-'));
  const models = new ModelStore({ workDir, slicer: null, openscad: null });
  const link = options.link ?? new FakeLink();
  const config = printerConfig(options.config);
  const uploads: { printer: PrinterConfig; localPath: string; remoteName: string }[] = [];
  const time = { now: 5_000_000 };
  const { messages, notifier } = notifierWith(options.notifyOk ?? true);
  const stops: string[] = [];
  const coordinator = new PrintCoordinator({
    printers: [{ config, link }],
    models,
    notifier,
    confirmation: 'notification-code',
    onOwnerStop: (printerId, requested) => { stops.push(`${printerId}:${String(requested)}`); },
    uploader: async (printer, localPath, remoteName) => { uploads.push({ printer, localPath, remoteName }); return `/${remoteName}`; },
    now: () => time.now,
    code: () => CODE,
    startWaitMs: 40,
    ...options.coordinator,
  });
  const model = await models.submit({ name: 'stand', format: 'gcode.3mf', content: slicedArchive([1, 2]).toString('base64') });
  return { workDir, models, link, config, uploads, time, messages, coordinator, model, stops, cleanup: () => rm(workDir, { recursive: true, force: true }) };
}

function expectError(code: string, pattern: RegExp = /./) {
  return (error: unknown) => {
    assert.ok(error instanceof ServiceError, String(error));
    assert.equal(error.code, code, error.message);
    assert.match(error.message, pattern);
    return true;
  };
}

/** Make the fake printer move to a state shortly after it acks a request. */
function advanceOnSend(link: FakeLink, state: Parameters<FakeLink['setState']>[0]): void {
  link.reply = async () => {
    setImmediate(() => { link.setState(state); });
    return { acked: true, result: 'success', reason: null };
  };
}

test('a print needs the code pushed to the owner; then the file is uploaded and started', async () => {
  const r = await rig();
  try {
    const plan = await r.coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id, plate: 2, amsMapping: [1] });
    assert.equal(plan.confirmation, 'code-sent-to-owner');
    assert.equal(plan.plate, 2);
    assert.equal(plan.useAms, true);
    assert.deepEqual(plan.amsMapping, [1]);
    assert.equal(plan.printerModel, 'P3C');
    assert.match(plan.warnings[0]!, /no sliceModelId/);
    assert.equal(JSON.stringify(plan).includes(CODE), false, 'the code never reaches the agent');
    assert.equal(r.messages.length, 1);
    assert.match(r.messages[0]!.message, new RegExp(`Code ${CODE} to print "stand"`));
    assert.equal(r.messages[0]!.priority, 4);
    assert.equal(r.link.sent.length, 0, 'nothing reaches the printer before confirmation');
    await assert.rejects(r.coordinator.confirm({ planId: plan.planId, code: '000000' }), expectError('CONFIRMATION_REQUIRED', /does not match/));
    await assert.rejects(r.coordinator.confirm({ planId: plan.planId }), expectError('CONFIRMATION_REQUIRED'));
    advanceOnSend(r.link, 'preparing');
    const result = await r.coordinator.confirm({ planId: plan.planId, code: CODE });
    assert.deepEqual(result, { printerId: 'p3c', action: 'print', outcome: 'accepted', printerReply: 'success', state: 'preparing', message: 'The printer is now preparing.' });
    const remoteName = `stand-${r.model.id.slice(0, 8)}.gcode.3mf`;
    assert.deepEqual(r.uploads, [{ printer: r.config, localPath: r.models.slicedPath(r.model.id), remoteName }]);
    assert.deepEqual(r.link.sent, [{
      kind: 'project_file',
      job: {
        url: `file:///sdcard/${remoteName}`, fileName: remoteName, md5: r.model.md5, plate: 2, useAms: true, amsMapping: [1],
        bedLeveling: true, timelapse: false, flowCalibration: false, vibrationCalibration: false, layerInspect: false,
      },
    }]);
    await assert.rejects(r.coordinator.confirm({ planId: plan.planId, code: CODE }), expectError('PLAN_NOT_FOUND'), 'plans are single-use');
  } finally {
    await r.cleanup();
  }
});

test('five wrong codes cancel the plan; expired plans are gone', async () => {
  const r = await rig();
  try {
    const plan = await r.coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id });
    for (let attempt = 1; attempt < 5; attempt += 1) {
      await assert.rejects(r.coordinator.confirm({ planId: plan.planId, code: '111111' }), expectError('CONFIRMATION_REQUIRED', /does not match/));
    }
    await assert.rejects(r.coordinator.confirm({ planId: plan.planId, code: '111111' }), expectError('CONFIRMATION_REQUIRED', /too many times/));
    await assert.rejects(r.coordinator.confirm({ planId: plan.planId, code: CODE }), expectError('PLAN_NOT_FOUND'));
    const second = await r.coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id, useAms: false, bedLeveling: false, timelapse: true });
    assert.equal(second.useAms, false);
    r.time.now += 300_000;
    await assert.rejects(r.coordinator.confirm({ planId: second.planId, code: CODE }), expectError('PLAN_NOT_FOUND'));
    assert.equal(r.link.sent.length, 0);
  } finally {
    await r.cleanup();
  }
});

test('ten wrong codes across plans lock printing and resuming for an hour and tell the owner', async () => {
  const r = await rig();
  try {
    const first = await r.coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id });
    const second = await r.coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id });
    const third = await r.coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id });
    for (let attempt = 0; attempt < 5; attempt += 1) await assert.rejects(r.coordinator.confirm({ planId: first.planId, code: '111111' }));
    for (let attempt = 0; attempt < 4; attempt += 1) await assert.rejects(r.coordinator.confirm({ planId: second.planId, code: '111111' }), expectError('CONFIRMATION_REQUIRED', /does not match/));
    await assert.rejects(r.coordinator.confirm({ planId: second.planId, code: '111111' }), expectError('CONFIRMATION_REQUIRED', /locked for 1 hour/));
    assert.equal(r.messages.at(-1)!.title, 'Print confirmation locked');
    await assert.rejects(r.coordinator.confirm({ planId: third.planId, code: CODE }), expectError('PLAN_NOT_FOUND'), 'pending coded plans are cancelled');
    await assert.rejects(r.coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id }), expectError('CAPABILITY_UNAVAILABLE', /locked until/));
    r.time.now += 3_600_000;
    const after = await r.coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id });
    advanceOnSend(r.link, 'printing');
    assert.equal((await r.coordinator.confirm({ planId: after.planId, code: CODE })).outcome, 'accepted');
    assert.equal(r.link.sent.length, 1);
  } finally {
    await r.cleanup();
  }
});

test('the lock still applies when the lock notice cannot be sent (Thai text)', async () => {
  const r = await rig();
  const titles: string[] = [];
  const notifier = {
    configured: true,
    wants: () => true,
    send: async (notification: { title: string }) => {
      titles.push(notification.title);
      if (titles.length > 2) throw new Error('notifier down');
      return true;
    },
  };
  const coordinator = new PrintCoordinator({
    printers: [{ config: r.config, link: r.link }], models: r.models, notifier: notifier as never,
    confirmation: 'notification-code', code: () => CODE, now: () => r.time.now, language: 'th',
  });
  try {
    const plans = [await coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id }), await coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id })];
    for (const plan of plans) {
      for (let attempt = 0; attempt < 5; attempt += 1) await assert.rejects(coordinator.confirm({ planId: plan.planId, code: '222222' }));
    }
    assert.equal(titles.at(-1), 'ล็อกการยืนยันการพิมพ์');
    await assert.rejects(coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id }), expectError('CAPABILITY_UNAVAILABLE', /locked until/));
  } finally {
    await r.cleanup();
  }
});

test('one print at a time per printer, and a job started during the upload stops the print', async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let duringUpload: () => void = () => undefined;
  const r = await rig({ coordinator: { uploader: async (_printer, _path, name) => { await gate; duringUpload(); return `/${name}`; } } });
  try {
    const first = await r.coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id });
    const second = await r.coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id });
    const running = r.coordinator.confirm({ planId: first.planId, code: CODE });
    await tick();
    await assert.rejects(r.coordinator.confirm({ planId: second.planId, code: CODE }), expectError('CAPABILITY_UNAVAILABLE', /Another print or resume/));
    duringUpload = () => { r.link.setState('printing', { jobName: 'started at the touchscreen' }); };
    release();
    await assert.rejects(running, expectError('STALE_PLAN', /now printing\. The file was uploaded but the print was not started/));
    assert.equal(r.link.sent.length, 0, 'no project_file was sent');
    r.link.setState('idle');
    duringUpload = () => { r.link.update({ fresh: false }); };
    await assert.rejects(r.coordinator.confirm({ planId: second.planId, code: CODE }), expectError('STALE_PLAN', /without a recent status/), 'the kept plan runs once the first is done; a stale status stops it');
  } finally {
    await r.cleanup();
  }
});

test('a print that fails right after starting is reported as failed, not accepted', async () => {
  const r = await rig();
  try {
    const plan = await r.coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id });
    r.link.reply = async () => {
      setImmediate(() => { r.link.setState('failed', { printError: '0500_4003' }); });
      return { acked: true, result: 'success', reason: null };
    };
    const failed = await r.coordinator.confirm({ planId: plan.planId, code: CODE });
    assert.equal(failed.outcome, 'failed');
    assert.equal(failed.state, 'failed');
    assert.match(failed.message, /reported the print as failed \(print_error 0500_4003\)/);
    // A failure left over from the previous print is not mistaken for this one.
    const retry = await r.coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id });
    r.link.reply = async () => {
      setImmediate(() => { r.link.setState('failed', { printError: '0500_4003' }); });
      return { acked: true, result: 'success', reason: null };
    };
    const leftover = await r.coordinator.confirm({ planId: retry.planId, code: CODE });
    assert.equal(leftover.outcome, 'accepted');
    assert.match(leftover.message, /did not change/);
    r.link.setState('paused', { printError: null });
    const resume = await r.coordinator.prepareResume({ printerId: 'p3c' });
    r.link.reply = async () => {
      setImmediate(() => { r.link.setState('failed', { printError: null }); });
      return { acked: true, result: 'success', reason: null };
    };
    const resumeFailed = await r.coordinator.confirm({ planId: resume.planId, code: CODE });
    assert.equal(resumeFailed.outcome, 'failed');
    assert.match(resumeFailed.message, /resume command but then reported the print as failed\. Check/);
  } finally {
    await r.cleanup();
  }
});

test('print preconditions: model, plate, slice target, printer state and connection', async () => {
  const r = await rig({ config: { sliceModelId: 'N7' } });
  try {
    const unsliced = await r.models.submit({ name: 'raw', format: 'stl', content: 'AAAA' });
    await assert.rejects(r.coordinator.preparePrint({ printerId: 'p3c', modelId: unsliced.id }), expectError('INVALID_ARGUMENT', /not sliced/));
    await assert.rejects(r.coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id, plate: 9 }), expectError('INVALID_ARGUMENT', /Available plates: 1, 2/));
    await assert.rejects(r.coordinator.preparePrint({ printerId: 'nope', modelId: r.model.id }), expectError('PRINTER_NOT_FOUND'));
    const ok = await r.coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id });
    assert.deepEqual(ok.warnings, [], 'a matching slice target needs no warning');
    const other = await r.models.submit({ name: 'other', format: 'gcode.3mf', content: slicedArchive([1], 'C12').toString('base64') });
    await assert.rejects(r.coordinator.preparePrint({ printerId: 'p3c', modelId: other.id }), expectError('INVALID_ARGUMENT', /sliced for printer model C12, not N7/));
    const anonymous = await r.models.submit({ name: 'anon', format: 'gcode.3mf', content: slicedArchive([1], null).toString('base64') });
    await assert.rejects(r.coordinator.preparePrint({ printerId: 'p3c', modelId: anonymous.id }), expectError('INVALID_ARGUMENT', /does not declare/));
    r.link.setState('printing');
    await assert.rejects(r.coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id }), expectError('CAPABILITY_UNAVAILABLE', /is printing/));
    r.link.setState('failed', { printError: '0300_4000' });
    const warned = await r.coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id });
    assert.match(warned.warnings[0]!, /still reports error 0300_4000/);
    r.link.update({ connection: 'retrying', lastFailure: 'connect' });
    await assert.rejects(r.coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id }), expectError('LIVE_UNAVAILABLE', /retrying\)\. Could not open a connection/));
    r.link.update({ connection: 'connecting', lastFailure: null });
    await assert.rejects(r.coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id }), expectError('LIVE_UNAVAILABLE', /still connecting/));
  } finally {
    await r.cleanup();
  }
});

test('a stale status is refreshed once; if it stays stale or the link drops, nothing is planned', async () => {
  const r = await rig();
  try {
    r.link.update({ fresh: false });
    r.link.onRefresh = () => { r.link.update({ fresh: true }); };
    await r.coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id });
    assert.equal(r.link.refreshes, 1);
    r.link.update({ fresh: false });
    r.link.onRefresh = null;
    await assert.rejects(r.coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id }), expectError('LIVE_UNAVAILABLE', /recent status/));
    r.link.onRefresh = () => { r.link.update({ connection: 'retrying', lastFailure: 'timeout' }); };
    await assert.rejects(r.coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id }), expectError('LIVE_UNAVAILABLE', /stopped responding/));
  } finally {
    await r.cleanup();
  }
});

test('at confirmation the printer is checked again and upload failures stop the print', async () => {
  const r = await rig();
  try {
    const plan = await r.coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id });
    r.link.setState('printing');
    await assert.rejects(r.coordinator.confirm({ planId: plan.planId, code: CODE }), expectError('STALE_PLAN', /not started/));
    r.link.setState('idle');
    const failing = await rig({ coordinator: { uploader: async () => { throw new Error('Uploading the file failed (FTPS on port 990).'); } } });
    try {
      const second = await failing.coordinator.preparePrint({ printerId: 'p3c', modelId: failing.model.id });
      await assert.rejects(failing.coordinator.confirm({ planId: second.planId, code: CODE }), expectError('LIVE_UNAVAILABLE', /port 990/));
      const third = await failing.coordinator.preparePrint({ printerId: 'p3c', modelId: failing.model.id });
      const weird = await rig({ coordinator: { uploader: async () => { throw 'not an error'; } } });
      try {
        const fourth = await weird.coordinator.preparePrint({ printerId: 'p3c', modelId: weird.model.id });
        await assert.rejects(weird.coordinator.confirm({ planId: fourth.planId, code: CODE }), expectError('LIVE_UNAVAILABLE', /^Upload failed\.$/));
      } finally {
        await weird.cleanup();
      }
      assert.ok(third.planId);
      assert.equal(failing.link.sent.length, 0);
    } finally {
      await failing.cleanup();
    }
  } finally {
    await r.cleanup();
  }
});

test('the default uploader goes through FTPS with the printer config', async () => {
  const calls: string[] = [];
  const client: FtpClientLike = {
    access: async (options) => { calls.push(`access:${options.host}:${options.password === P_CODE}`); },
    ensureDir: async (path) => { calls.push(`ensureDir:${path}`); },
    uploadFrom: async (_source, remote) => { calls.push(`upload:${remote}`); },
    close: () => { calls.push('close'); },
  };
  const link = new FakeLink();
  advanceOnSend(link, 'printing');
  const r = await rig({ link, config: { uploadDir: '/cache', fileUrl: 'ftp://{path}' }, coordinator: { uploader: undefined as never, ftpFactory: () => client } });
  try {
    const plan = await r.coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id });
    const result = await r.coordinator.confirm({ planId: plan.planId, code: CODE });
    assert.equal(result.state, 'printing');
    const remote = `/cache/stand-${r.model.id.slice(0, 8)}.gcode.3mf`;
    assert.deepEqual(calls, [`access:${P_HOST}:true`, 'ensureDir:/cache', `upload:${remote}`, 'close']);
    const sent = link.sent[0];
    assert.ok(sent?.kind === 'project_file');
    assert.equal(sent.job.url, `ftp://cache/stand-${r.model.id.slice(0, 8)}.gcode.3mf`);
  } finally {
    await r.cleanup();
  }
});

test('resume is planned like a print and only from a paused printer', async () => {
  const link = new FakeLink('p3c', printStatus({ state: 'printing', jobName: 'vase' }));
  const r = await rig({ link });
  try {
    await assert.rejects(r.coordinator.prepareResume({ printerId: 'p3c' }), expectError('CAPABILITY_UNAVAILABLE', /only a paused print/));
    link.setState('paused', { printError: '0700_8010' });
    const plan = await r.coordinator.prepareResume({ printerId: 'p3c' });
    assert.equal(plan.action, 'resume');
    assert.equal(plan.plate, null);
    assert.equal(plan.useAms, null);
    assert.equal(plan.amsMapping, null);
    assert.equal(plan.jobName, 'vase');
    assert.match(plan.warnings[0]!, /0700_8010/);
    assert.match(r.messages.at(-1)!.message, /to resume "vase"/);
    advanceOnSend(link, 'printing');
    const result = await r.coordinator.confirm({ planId: plan.planId, code: CODE });
    assert.equal(result.outcome, 'accepted');
    assert.deepEqual(link.sent, [{ kind: 'resume' }]);
    link.setState('paused', { jobName: null, printError: null });
    const again = await r.coordinator.prepareResume({ printerId: 'p3c' });
    assert.equal(again.jobName, 'paused print');
    assert.deepEqual(again.warnings, []);
    link.setState('printing');
    await assert.rejects(r.coordinator.confirm({ planId: again.planId, code: CODE }), expectError('STALE_PLAN', /nothing was resumed/));
  } finally {
    await r.cleanup();
  }
});

test('pause and stop act at once with state checks and report what the printer did', async () => {
  const link = new FakeLink('p3c', printStatus({ state: 'printing' }));
  const r = await rig({ link });
  try {
    advanceOnSend(link, 'paused');
    assert.equal((await r.coordinator.pause('p3c')).state, 'paused');
    advanceOnSend(link, 'idle');
    assert.equal((await r.coordinator.stop('p3c')).state, 'idle');
    assert.deepEqual(r.stops, ['p3c:true'], 'the watcher hears about the owner\'s stop');
    await assert.rejects(r.coordinator.pause('p3c'), expectError('CAPABILITY_UNAVAILABLE', /idle; there is no print to pause/));
    await assert.rejects(r.coordinator.stop('p3c'), expectError('CAPABILITY_UNAVAILABLE', /no print to stop/));
    // An unknown state (an unmapped word from new firmware) or a stale status never blocks the safety actions.
    link.setState('unknown');
    advanceOnSend(link, 'paused');
    assert.equal((await r.coordinator.pause('p3c')).outcome, 'accepted');
    link.update({ status: printStatus({ state: 'finished' }), fresh: false });
    advanceOnSend(link, 'idle');
    assert.equal((await r.coordinator.stop('p3c')).outcome, 'accepted');
    link.update({ fresh: true });
    link.update({ status: null });
    link.reply = async () => ({ acked: true, result: 'success', reason: 'queued' });
    const slow = await r.coordinator.pause('p3c');
    assert.equal(slow.outcome, 'accepted');
    assert.equal(slow.printerReply, 'success: queued');
    assert.equal(slow.state, null);
    assert.match(slow.message, /did not change within 0 s/);
    link.reply = async () => ({ acked: false, why: 'timeout' });
    const silent = await r.coordinator.stop('p3c');
    assert.equal(silent.outcome, 'no-ack');
    assert.equal(silent.printerReply, null);
    link.update({ connection: 'halted', lastFailure: 'tls-verify' });
    await assert.rejects(r.coordinator.pause('p3c'), expectError('LIVE_UNAVAILABLE', /certificate/));
    await assert.rejects(r.coordinator.stop('p3c'), expectError('LIVE_UNAVAILABLE'));
    assert.deepEqual(r.stops, ['p3c:true', 'p3c:true', 'p3c:true'], 'a stop without an answer keeps the marker');
  } finally {
    await r.cleanup();
  }
});

test('a rejected command explains Developer Mode; send failures are reported', async () => {
  const link = new FakeLink('p3c', printStatus({ state: 'printing' }));
  const r = await rig({ link });
  try {
    link.reply = async () => ({ acked: true, result: 'failed', reason: 'mqtt message verify failed' });
    const rejected = await r.coordinator.pause('p3c');
    assert.equal(rejected.outcome, 'rejected');
    assert.equal(rejected.printerReply, 'failed: mqtt message verify failed');
    assert.match(rejected.message, /Developer Mode/);
    assert.equal(rejected.state, 'printing');
    link.reply = async () => ({ acked: true, result: 'error', reason: null });
    const plain = await r.coordinator.stop('p3c');
    assert.equal(plain.printerReply, 'error');
    assert.doesNotMatch(plain.message, /Developer Mode/);
    assert.deepEqual(r.stops, ['p3c:true', 'p3c:false'], 'a refused stop withdraws the stop marker');
    link.update({ status: null });
    assert.equal((await r.coordinator.stop('p3c')).state, null);
    link.reply = async () => { throw new LinkError('The printer is not connected.'); };
    await assert.rejects(r.coordinator.pause('p3c'), expectError('LIVE_UNAVAILABLE', /not connected/));
    link.reply = async () => { throw new Error('boom'); };
    await assert.rejects(r.coordinator.pause('p3c'), expectError('LIVE_UNAVAILABLE', /could not be sent/));
    r.stops.length = 0;
    await assert.rejects(r.coordinator.stop('p3c'), expectError('LIVE_UNAVAILABLE', /could not be sent/));
    assert.deepEqual(r.stops, ['p3c:true', 'p3c:false'], 'a stop that could not be sent withdraws the stop marker');
  } finally {
    await r.cleanup();
  }
});

test('agent confirmation needs no code; code confirmation needs a working notifier', async () => {
  const r = await rig({ coordinator: { confirmation: 'agent', notifier: null } });
  try {
    const plan = await r.coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id });
    assert.equal(plan.confirmation, 'agent');
    assert.match(plan.instructions, /Ask the owner to confirm/);
    advanceOnSend(r.link, 'printing');
    assert.equal((await r.coordinator.confirm({ planId: plan.planId })).outcome, 'accepted');
    assert.throws(() => new PrintCoordinator({ printers: [], models: r.models, notifier: null, confirmation: 'notification-code' }), expectError('LIVE_CONFIG_INVALID'));
    const unconfigured = new Notifier({ events: [], offlineAlertSeconds: 120, language: 'en' });
    assert.throws(() => new PrintCoordinator({ printers: [], models: r.models, notifier: unconfigured, confirmation: 'notification-code' }), /configured notifier/);
  } finally {
    await r.cleanup();
  }
  const undelivered = await rig({ notifyOk: false });
  try {
    await assert.rejects(undelivered.coordinator.preparePrint({ printerId: 'p3c', modelId: undelivered.model.id }), expectError('CAPABILITY_UNAVAILABLE', /could not be delivered/));
  } finally {
    await undelivered.cleanup();
  }
});

test('Thai confirmation text, the prepare rate limit and the default code generator', async () => {
  const r = await rig({ coordinator: { language: 'th', code: undefined as never } });
  try {
    const plan = await r.coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id });
    const message = r.messages[0]!.message;
    assert.match(message, /^รหัสยืนยัน \d{6} สำหรับพิมพ์ "stand"/);
    assert.match(r.messages[0]!.title, /ขอยืนยันการพิมพ์/);
    const code = /\d{6}/.exec(message)![0];
    advanceOnSend(r.link, 'printing');
    assert.equal((await r.coordinator.confirm({ planId: plan.planId, code })).outcome, 'accepted');
    r.link.setState('paused');
    await r.coordinator.prepareResume({ printerId: 'p3c' });
    assert.match(r.messages.at(-1)!.title, /พิมพ์ต่อ/);
    r.link.setState('idle');
    for (let index = 0; index < 8; index += 1) await r.coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id });
    await assert.rejects(r.coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id }), expectError('CAPABILITY_UNAVAILABLE', /Too many print requests/));
    assert.equal(r.messages.length, 10, 'no code is pushed for a refused request');
    r.time.now += 600_000;
    assert.equal((await r.coordinator.preparePrint({ printerId: 'p3c', modelId: r.model.id })).confirmation, 'code-sent-to-owner');
  } finally {
    await r.cleanup();
  }
});
