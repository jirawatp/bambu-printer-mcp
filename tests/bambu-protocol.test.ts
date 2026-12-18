import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRequest } from '../src/bambu-commands.js';
import type { ProjectFileJob } from '../src/bambu-commands.js';
import { mergeReport, normalizeReport, readReportMessage } from '../src/bambu-status.js';
import { MqttDecoder } from '../src/mqtt-codec.js';
import { MAX_REQUEST_BYTES, classifyRequestPublish, encodeRequestPublish } from '../src/mqtt-request.js';
import { REQUEST_TOPIC } from './printer-helpers.js';

const bytes = (value: unknown): Buffer => Buffer.from(JSON.stringify(value), 'utf8');

test('partial reports merge into the last full report instead of erasing fields', () => {
  let report = mergeReport({}, {
    command: 'push_status', gcode_state: 'RUNNING', mc_percent: 10, mc_remaining_time: 90, layer_num: 3, total_layer_num: 200,
    bed_temper: 55, bed_target_temper: 60, nozzle_temper: 219.6, nozzle_target_temper: 220, chamber_temper: 31,
    subtask_name: 'bracket', print_error: 0, hms: [], wifi_signal: '-40dBm', ipcam: { rtsp_url: 'x' },
  });
  report = mergeReport(report, { command: 'push_status', mc_percent: 11 });
  report = mergeReport(report, { command: 'push_status', device: { bed_temp: (60 << 16) | 58 } });
  const status = normalizeReport(report);
  assert.deepEqual(status, {
    state: 'printing', rawState: 'RUNNING', progressPercent: 11, remainingSeconds: 5_400, layer: 3, totalLayers: 200,
    bedC: 58, bedTargetC: 60, nozzleC: 219.6, nozzleTargetC: 220, chamberC: 31, jobName: 'bracket', printError: null, hms: [],
  });
  assert.equal('wifi_signal' in report, false, 'network data is not retained');
  assert.equal('ipcam' in report, false, 'camera data is not retained');
});

test('every documented gcode_state maps; unknown words stay unknown with the raw word kept', () => {
  const cases: [string, string][] = [
    ['IDLE', 'idle'], ['INIT', 'idle'], ['OFFLINE', 'unknown'], ['PREPARE', 'preparing'], ['SLICING', 'preparing'],
    ['RUNNING', 'printing'], ['PAUSE', 'paused'], ['FINISH', 'finished'], ['FAILED', 'failed'], ['SOMETHING_NEW', 'unknown'],
    ['toString', 'unknown'],
  ];
  for (const [raw, state] of cases) {
    const status = normalizeReport({ gcode_state: raw });
    assert.equal(status.state, state, raw);
    assert.equal(status.rawState, raw);
  }
  assert.equal(normalizeReport({ gcode_state: 7 }).rawState, null);
  assert.equal(normalizeReport({}).state, 'unknown');
});

test('numbers are bounded and parsed only from plain numeric text', () => {
  const status = normalizeReport({
    mc_percent: '55', mc_remaining_time: -1, layer_num: 2.5, total_layer_num: '1e3', bed_temper: 999,
    bed_target_temper: '60.5', nozzle_temper: Number.NaN, nozzle_target_temper: null, chamber_temper: -30,
  });
  assert.equal(status.progressPercent, 55);
  assert.equal(status.remainingSeconds, null);
  assert.equal(status.layer, null);
  assert.equal(status.totalLayers, null);
  assert.equal(status.bedC, null);
  assert.equal(status.bedTargetC, 60.5);
  assert.equal(status.nozzleC, null);
  assert.equal(status.nozzleTargetC, null);
  assert.equal(status.chamberC, null);
  assert.equal(normalizeReport({ device_bed_temp: (60 << 16) | 400, bed_temper: 41 }).bedC, 41, 'an implausible packed value falls back');
  assert.equal(normalizeReport({ device_bed_temp: 'junk', bed_temper: 42 }).bedC, 42);
});

test('print errors and HMS codes are formatted like the vendor wiki with a severity', () => {
  const status = normalizeReport({
    print_error: 0x0300_4000,
    hms: [
      { attr: 0x0300_0100, code: 0x0001_0007 },
      { attr: 0x0500_0200, code: 0x0002_0001 },
      { attr: 0x0700_0300, code: 0x0003_0001 },
      { attr: 0x1200_0400, code: 0x0004_0002 },
      { attr: 0x0c00_0500, code: 0x0009_0001 },
      { attr: 'x', code: 1 },
      'not-an-object',
    ],
  });
  assert.equal(status.printError, '0300_4000');
  assert.deepEqual(status.hms, [
    { code: '0300_0100_0001_0007', severity: 'fatal' },
    { code: '0500_0200_0002_0001', severity: 'serious' },
    { code: '0700_0300_0003_0001', severity: 'common' },
    { code: '1200_0400_0004_0002', severity: 'info' },
    { code: '0C00_0500_0009_0001', severity: 'unknown' },
  ]);
  assert.deepEqual(normalizeReport({ hms: 'none', print_error: 0 }).hms, []);
  assert.equal(normalizeReport({ print_error: 0 }).printError, null);
  const many = normalizeReport({ hms: Array.from({ length: 40 }, () => ({ attr: 1, code: 0x0002_0000 })) });
  assert.equal(many.hms.length, 32, 'HMS lists are capped');
});

test('job names lose control characters and are length-bounded', () => {
  assert.equal(normalizeReport({ subtask_name: 'bad\u0007\nname\u001b[31m' }).jobName, 'badname[31m');
  assert.equal(normalizeReport({ subtask_name: '  \u0000 ' }).jobName, null);
  assert.equal(normalizeReport({ subtask_name: 'x'.repeat(300) }).jobName?.length, 120);
  assert.equal(normalizeReport({ subtask_name: 5 }).jobName, null);
});

test('report messages are classified as status, ack or ignored without echoing bad input', () => {
  assert.deepEqual(readReportMessage(bytes({ print: { command: 'push_status', mc_percent: 1 } })), { kind: 'status', print: { command: 'push_status', mc_percent: 1 } });
  assert.deepEqual(readReportMessage(bytes({ print: { command: 'pause', sequence_id: '42', result: 'success', reason: 'ok\u0007' } })), {
    kind: 'ack', command: 'pause', sequenceId: '42', result: 'success', reason: 'ok',
  });
  assert.deepEqual(readReportMessage(bytes({ print: { command: 'stop', sequence_id: 7 } })), {
    kind: 'ack', command: 'stop', sequenceId: null, result: null, reason: null,
  });
  for (const payload of [Buffer.from('{not json'), Buffer.from([0xff, 0xfe]), bytes([1]), bytes({ info: {} }), bytes({ print: [] }), bytes({ print: { command: 3 } })]) {
    assert.deepEqual(readReportMessage(payload), { kind: 'ignored' });
  }
  assert.deepEqual(readReportMessage(bytes({ print: { command: 'push_status' } }), 4), { kind: 'ignored' }, 'oversized payloads are ignored');
});

const job: ProjectFileJob = {
  url: 'file:///sdcard/part-1.gcode.3mf', fileName: 'part-1.gcode.3mf', plate: 2, md5: 'a'.repeat(32), useAms: true, amsMapping: [0, 2],
  bedLeveling: true, flowCalibration: false, vibrationCalibration: false, layerInspect: true, timelapse: false,
};

test('only the allowlisted requests can be built, with the documented shapes', () => {
  assert.deepEqual(buildRequest({ kind: 'pushall' }, '9'), { pushing: { sequence_id: '9', command: 'pushall', version: 1, push_target: 1 } });
  for (const kind of ['pause', 'resume', 'stop'] as const) {
    assert.deepEqual(buildRequest({ kind }, '10'), { print: { sequence_id: '10', command: kind, param: '' } });
  }
  assert.deepEqual(buildRequest({ kind: 'project_file', job }, '11'), {
    print: {
      sequence_id: '11', command: 'project_file', param: 'Metadata/plate_2.gcode', project_id: '0', profile_id: '0', task_id: '0', subtask_id: '0',
      subtask_name: 'part-1', file: 'part-1.gcode.3mf', url: 'file:///sdcard/part-1.gcode.3mf', md5: 'a'.repeat(32), timelapse: false,
      bed_type: 'auto', bed_levelling: true, flow_cali: false, vibration_cali: false, layer_inspect: true, use_ams: true, ams_mapping: [0, 2],
    },
  });
});

test('request PUBLISH frames are QoS 0, non-retained and decode back to the same topic and payload', () => {
  const payload = bytes({ print: { command: 'pause' } });
  const frame = Buffer.from(encodeRequestPublish(REQUEST_TOPIC, payload));
  assert.equal(frame[0], 0x30);
  assert.equal(classifyRequestPublish(frame), REQUEST_TOPIC);
  const [packet] = new MqttDecoder(1 << 20).push(frame);
  assert.deepEqual(packet, { type: 'publish', topic: REQUEST_TOPIC, payload, retain: false });
  const large = Buffer.from(encodeRequestPublish(REQUEST_TOPIC, Buffer.alloc(20_000, 0x61)));
  assert.equal(classifyRequestPublish(large), REQUEST_TOPIC, 'multi-byte remaining lengths');
});

test('request PUBLISH encoding refuses wildcards, empty or oversized input', () => {
  for (const topic of ['', 'device/+/request', 'device/#', 'a\u0000b', 'x'.repeat(257)]) {
    assert.throws(() => encodeRequestPublish(topic, Buffer.from('{}')), RangeError, topic);
  }
  assert.throws(() => encodeRequestPublish(REQUEST_TOPIC, Buffer.alloc(0)), RangeError);
  assert.throws(() => encodeRequestPublish(REQUEST_TOPIC, Buffer.alloc(MAX_REQUEST_BYTES + 1)), RangeError);
});

test('classifyRequestPublish accepts exactly one well-formed QoS 0 PUBLISH and nothing else', () => {
  const good = Buffer.from(encodeRequestPublish(REQUEST_TOPIC, Buffer.from('{}')));
  const cases: Buffer[] = [
    Buffer.alloc(0),
    Buffer.from([0x31, ...good.subarray(1)]),
    Buffer.from([0x32, ...good.subarray(1)]),
    Buffer.concat([good, good]),
    good.subarray(0, good.length - 1),
    Buffer.from([0x30]),
    Buffer.from([0x30, 0x80, 0x80, 0x80, 0x80, 0x01]),
    Buffer.from([0x30, 0x02, 0x00, 0x00]),
    Buffer.from([0x30, 0x04, 0x00, 0x05, 0x61, 0x62]),
    Buffer.from([0x30, 0x03, 0x00, 0x01, 0x61]),
    Buffer.from([0x30, 0x04, 0x00, 0x01, 0xff, 0x61]),
  ];
  for (const frame of cases) assert.equal(classifyRequestPublish(frame), null, frame.toString('hex'));
});
