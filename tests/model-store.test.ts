import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ServiceError } from '../src/domain.js';
import { MAX_ACTIVE_SUBMITS, MAX_MODELS, MAX_OPENSCAD_CHARS, ModelStore, realRunner, safeName, toolEnvironment } from '../src/model-store.js';
import type { Runner } from '../src/model-store.js';
import { slicedArchive } from './printer-helpers.js';

const slicer = { command: '/opt/slicer', args: ['--slice', '0', '--export-3mf', '{output}', '{input}'], timeoutSeconds: 30 };
const openscad = { command: '/opt/openscad', args: ['--backend=manifold'], timeoutSeconds: 20 };

async function withDir(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'bambu-models-'));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** A fake tool runner: the "slicer" writes a sliced archive to {output}; "openscad" writes an STL. */
function fakeRunner(options: { archive?: Buffer; failWith?: string; skipOutput?: boolean } = {}) {
  const calls: { command: string; args: string[]; timeoutMs: number }[] = [];
  const run: Runner = async (command, args, runOptions) => {
    calls.push({ command, args, timeoutMs: runOptions.timeoutMs });
    if (options.failWith !== undefined) throw new Error(options.failWith);
    if (options.skipOutput === true) return;
    if (command === openscad.command) await writeFile(args[args.indexOf('-o') + 1]!, 'solid x\nendsolid x\n');
    else await writeFile(args[args.indexOf('--export-3mf') + 1]!, options.archive ?? slicedArchive([1, 2]));
  };
  return { calls, run };
}

test('an already sliced .gcode.3mf is stored as is, inspected and hashed', async () => {
  await withDir(async (workDir) => {
    const archive = slicedArchive([1]);
    const store = new ModelStore({ workDir, slicer: null, openscad: null, now: () => new Date('2026-12-18T00:00:00Z') });
    const record = await store.submit({ name: 'Phone Stand v2!', format: 'gcode.3mf', content: archive.toString('base64') });
    assert.equal(record.name, 'Phone-Stand-v2');
    assert.equal(record.sliced, true);
    assert.equal(record.createdAt, '2026-12-18T00:00:00.000Z');
    assert.equal(record.md5, createHash('md5').update(archive).digest('hex'));
    assert.equal(record.sizeBytes, archive.length);
    assert.deepEqual(record.slice, { plates: [1], printerModelId: 'N7', nozzleDiameters: '0.4' });
    assert.deepEqual(await readFile(store.slicedPath(record.id)), archive);
    assert.deepEqual(store.list().map((item) => item.id), [record.id]);
    const copy = store.get(record.id);
    copy.notes.push('tampered');
    assert.deepEqual(store.get(record.id).notes, [], 'records are returned as copies');
  });
});

test('STL and 3MF are sliced with the configured slicer; OpenSCAD is rendered first', async () => {
  await withDir(async (workDir) => {
    const tools = fakeRunner();
    const store = new ModelStore({ workDir, slicer, openscad, run: tools.run });
    const stl = await store.submit({ name: 'cube', format: 'stl', content: Buffer.from('solid cube').toString('base64') });
    assert.equal(stl.sliced, true);
    assert.deepEqual(stl.slice?.plates, [1, 2]);
    const call = tools.calls[0]!;
    assert.equal(call.command, '/opt/slicer');
    assert.equal(call.timeoutMs, 30_000);
    assert.ok(call.args.at(-1)!.endsWith('cube.stl') && call.args.includes(store.slicedPath(stl.id)));
    const scad = await store.submit({ name: 'knob', format: 'openscad', content: 'cylinder(h=10, r=5);' });
    assert.equal(scad.sliced, true);
    assert.deepEqual(tools.calls.map((item) => item.command), ['/opt/slicer', '/opt/openscad', '/opt/slicer']);
    assert.deepEqual(tools.calls[1]!.args.slice(0, 2), ['--backend=manifold', '-o']);
    assert.equal(tools.calls[1]!.timeoutMs, 20_000);
    const project = await store.submit({ name: 'proj', format: '3mf', content: slicedArchive([1], null).toString('base64') });
    assert.equal(project.slice?.printerModelId, 'N7');
  });
});

test('without a slicer an STL is kept but marked not printable', async () => {
  await withDir(async (workDir) => {
    const store = new ModelStore({ workDir, slicer: null, openscad: null });
    const record = await store.submit({ name: 'raw', format: 'stl', content: Buffer.from('solid').toString('base64') });
    assert.equal(record.sliced, false);
    assert.match(record.notes[0]!, /No slicer is configured/);
    assert.throws(() => store.slicedPath(record.id), /not sliced/);
    assert.throws(() => store.get('00000000-0000-4000-8000-000000000000'), ServiceError);
  });
});

test('bad input and tool failures are reported and leave nothing behind', async () => {
  await withDir(async (workDir) => {
    const reject = async (store: ModelStore, input: Parameters<ModelStore['submit']>[0], pattern: RegExp) => {
      await assert.rejects(store.submit(input), (error: unknown) => error instanceof ServiceError && pattern.test(error.message));
    };
    const plain = new ModelStore({ workDir, slicer: null, openscad: null });
    await reject(plain, { name: 'x', format: 'openscad', content: '' }, /1 to 200000/);
    await reject(plain, { name: 'x', format: 'openscad', content: 'x'.repeat(MAX_OPENSCAD_CHARS + 1) }, /1 to 200000/);
    await reject(plain, { name: 'x', format: 'openscad', content: 'cube(1);' }, /OpenSCAD rendering is not configured/);
    await reject(plain, { name: 'x', format: 'stl', content: '' }, /base64/);
    await reject(plain, { name: 'x', format: 'gcode.3mf', content: Buffer.from('not a zip archive, just text').toString('base64') }, /Not a ZIP/);
    await reject(plain, { name: 'x', format: 'gcode.3mf', content: slicedArchive([]).toString('base64') }, /not sliced/);
    const failing = new ModelStore({ workDir, slicer, openscad, run: fakeRunner({ failWith: 'ERROR: manifold\u0007 broken' }).run });
    await reject(failing, { name: 'x', format: 'stl', content: 'AAAA' }, /Slicing failed\. ERROR: manifold/);
    await reject(failing, { name: 'x', format: 'openscad', content: 'cube(1);' }, /OpenSCAD failed/);
    const silent = new ModelStore({ workDir, slicer, openscad: null, run: fakeRunner({ failWith: '' }).run });
    await reject(silent, { name: 'x', format: 'stl', content: 'AAAA' }, /^Slicing failed\.$/);
    const noOutput = new ModelStore({ workDir, slicer, openscad: null, run: fakeRunner({ skipOutput: true }).run });
    await reject(noOutput, { name: 'x', format: '3mf', content: 'AAAA' }, /did not write/);
    const badArgs = new ModelStore({ workDir, slicer: { ...slicer, args: ['--export-3mf', '{output}'] }, openscad: null, run: fakeRunner().run });
    await reject(badArgs, { name: 'x', format: 'stl', content: 'AAAA' }, /must contain \{input\}/);
    const unsliced = new ModelStore({ workDir, slicer, openscad: null, run: fakeRunner({ archive: slicedArchive([]) }).run });
    await reject(unsliced, { name: 'x', format: 'stl', content: 'AAAA' }, /not sliced/);
    assert.deepEqual(await readdir(join(workDir, 'models')), [], 'failed submissions are removed');
  });
});

test('the real runner runs without a shell and reduces failures to a bounded stderr tail', async () => {
  await realRunner(process.execPath, ['-e', 'process.exit(0)'], { cwd: tmpdir(), timeoutMs: 10_000 });
  await assert.rejects(
    realRunner(process.execPath, ['-e', 'process.stderr.write("x".repeat(1000) + "\\u0007tail"); process.exit(3)'], { cwd: tmpdir(), timeoutMs: 10_000 }),
    (error: unknown) => error instanceof Error && error.message.length === 400 && error.message.endsWith('tail') && !error.message.includes('\u0007'),
  );
});

test('model names always become printer-safe file names', () => {
  assert.equal(safeName('_bracket'), 'bracket');
  assert.equal(safeName('.-_ v2 stand_'), 'v2-stand');
  assert.equal(safeName('ชิ้นงาน'), 'model');
  assert.equal(safeName('...'), 'model');
  assert.equal(safeName(`a${'b'.repeat(60)}`).length, 48);
});

test('agent OpenSCAD source cannot read other files', async () => {
  await withDir(async (workDir) => {
    const tool = fakeRunner();
    const store = new ModelStore({ workDir, slicer, openscad, run: tool.run });
    for (const content of [
      'include <secrets.scad>', 'use<lib.scad> cube(1);', 'import("/etc/hosts");', 'import_stl("a.stl");', 'surface(file = "map.dat");', 'dxf_linear_extrude(file="a.dxf", height=1);',
      'import/**/("/etc/hosts");', 'import // x\n("/etc/hosts");', 'surface/* */(file = "map.dat");', 'linear_extrude(1) foo(file="a.dxf");', 'include></etc/passwd>',
      'x = "a"; import("b");', 'x = "say \\"hi\\""; use <c.scad>',
    ]) {
      await assert.rejects(store.submit({ name: 'x', format: 'openscad', content }), (error: unknown) => error instanceof ServiceError && /self-contained/.test(error.message), content);
    }
    assert.deepEqual(tool.calls, [], 'OpenSCAD never ran');
    assert.equal((await store.submit({ name: 'ok', format: 'openscad', content: '// imported from a sketch\ncube([10, 10, 2]);' })).sliced, true);
    assert.equal((await store.submit({ name: 'text', format: 'openscad', content: '/* use include */ text("import file = data"); // surface' })).sliced, true, 'the words inside comments and strings are fine');
    assert.equal(tool.calls.length, 4, 'both self-contained models ran OpenSCAD and the slicer');
  });
});

test('tools get a minimal environment without the server\'s secrets', async () => {
  const env = toolEnvironment({ PATH: '/usr/bin', HOME: '/home/owner', P3C_CODE: 'secret', BAMBU_HTTP_TOKEN: 'secret' });
  assert.deepEqual(env, { PATH: '/usr/bin', HOME: '/home/owner' });
  process.env.BAMBU_TEST_SECRET_FOR_RUNNER = 'synthetic';
  try {
    await realRunner(process.execPath, ['-e', 'process.exit(process.env.BAMBU_TEST_SECRET_FOR_RUNNER === undefined ? 0 : 7)'], { cwd: tmpdir(), timeoutMs: 10_000 });
  } finally {
    delete process.env.BAMBU_TEST_SECRET_FOR_RUNNER;
  }
});

test('the store keeps the newest models and processes a bounded number at once', async () => {
  await withDir(async (workDir) => {
    const store = new ModelStore({ workDir, slicer: null, openscad: null });
    const content = slicedArchive([1]).toString('base64');
    const first = await store.submit({ name: 'first', format: 'gcode.3mf', content });
    const kept = await store.submit({ name: 'kept', format: 'gcode.3mf', content });
    for (let index = 0; index < MAX_MODELS - 2; index += 1) await store.submit({ name: `m${index}`, format: 'gcode.3mf', content });
    store.get(kept.id);
    await store.submit({ name: 'newest', format: 'gcode.3mf', content });
    await store.submit({ name: 'newer', format: 'gcode.3mf', content });
    assert.equal(store.list().length, MAX_MODELS);
    assert.throws(() => store.get(first.id), /Unknown model id \(models not used recently/);
    assert.equal(store.get(kept.id).id, kept.id, 'a model in use is kept even though it is older');
    assert.equal((await readdir(join(workDir, 'models'))).includes(first.id), false, 'its files are deleted');
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const blocked = new ModelStore({ workDir, slicer, openscad: null, run: async (_command, args) => { await gate; await writeFile(args[args.indexOf('--export-3mf') + 1]!, slicedArchive([1])); } });
    const running = Array.from({ length: MAX_ACTIVE_SUBMITS }, () => blocked.submit({ name: 'slow', format: 'stl', content: 'AAAA' }));
    await assert.rejects(blocked.submit({ name: 'extra', format: 'stl', content: 'AAAA' }), /still being processed/);
    release();
    assert.ok((await Promise.all(running)).every((record) => record.sliced));
    assert.equal((await blocked.submit({ name: 'after', format: 'stl', content: 'AAAA' })).sliced, true);
  });
});
