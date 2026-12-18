import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CommandConfig } from './bambu-config.js';
import { ServiceError } from './domain.js';
import { ArchiveError, inspectSlicedFile } from './three-mf.js';
import type { SlicedFileInfo } from './three-mf.js';

/**
 * Local intake for models sent by an agent. Supported inputs:
 * - `openscad`: OpenSCAD source text, rendered to STL with the configured `openscad` command;
 * - `stl` or `3mf` (base64): a model or unsliced project, sliced with the configured slicer;
 * - `gcode.3mf` (base64): an already sliced Bambu file, used as is.
 * Files stay under the work directory; tools run without a shell and with a timeout.
 */

export type ModelFormat = 'openscad' | 'stl' | '3mf' | 'gcode.3mf';

export const MAX_OPENSCAD_CHARS = 200_000;
export const MAX_BINARY_BYTES = 50 * 1024 * 1024;
/** Models kept at once; the least recently used is deleted (with its files) beyond this. */
export const MAX_MODELS = 30;
/** Models processed (written, rendered, sliced) at the same time. */
export const MAX_ACTIVE_SUBMITS = 2;

/**
 * OpenSCAD names that read other files. Agent-written source must be self-contained, so a model
 * cannot pull in local files (and echo them back in an error). Comments and string literals are
 * removed first, so `import/**\/(...)` cannot hide a call; the names themselves are then refused
 * anywhere, along with any `file =` parameter (older linear_extrude/rotate_extrude forms).
 */
const OPENSCAD_FILE_ACCESS = /\b(?:include|use|import(?:_\w+)?|surface|dxf_\w+)\b|\bfile\s*=/;

/** Source with comments and complete string literals blanked; anything unterminated stays and is checked. */
export function openscadCode(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\[\s\S]|[^"\\])*"/g, ' ');
}

export function readsOtherFiles(source: string): boolean {
  return OPENSCAD_FILE_ACCESS.test(openscadCode(source));
}

/** Environment for the slicer and OpenSCAD: enough to run, without the server's secrets. */
const TOOL_ENV_KEYS = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TMP', 'TEMP', 'SYSTEMROOT', 'WINDIR', 'APPDATA', 'LOCALAPPDATA', 'XDG_RUNTIME_DIR'];

export function toolEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of TOOL_ENV_KEYS) if (source[key] !== undefined) env[key] = source[key];
  return env;
}

export interface ModelRecord {
  id: string;
  name: string;
  format: ModelFormat;
  createdAt: string;
  /** True once a printable sliced 3MF exists. */
  sliced: boolean;
  sizeBytes: number | null;
  md5: string | null;
  slice: SlicedFileInfo | null;
  notes: string[];
}

interface StoredModel {
  record: ModelRecord;
  slicedPath: string | null;
}

export type Runner = (command: string, args: string[], options: { cwd: string; timeoutMs: number }) => Promise<void>;

/** Run a configured tool without a shell; failure text is reduced to a short, bounded tail. */
export const realRunner: Runner = (command, args, options) => new Promise((resolve, reject) => {
  execFile(command, args, { cwd: options.cwd, env: toolEnvironment(process.env), timeout: options.timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, _stdout, stderr) => {
    if (error === null) resolve();
    else reject(new Error(String(stderr).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').slice(-400)));
  });
});

export interface ModelStoreOptions {
  workDir: string;
  slicer: CommandConfig | null;
  openscad: CommandConfig | null;
  run?: Runner;
  now?: () => Date;
}

/** A file-system and printer safe name: starts with a letter or digit, at most 48 characters. */
export function safeName(name: string): string {
  const cleaned = name.normalize('NFKD').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 48).replace(/[-._]+$/, '');
  return cleaned.length > 0 ? cleaned : 'model';
}

function expand(args: string[], values: Record<string, string>): string[] {
  return args.map((arg) => arg.replace(/\{(input|output|outputDir)\}/g, (_match, key: string) => values[key]!));
}

export class ModelStore {
  readonly #models = new Map<string, StoredModel>();
  readonly #options: ModelStoreOptions;
  readonly #run: Runner;
  readonly #now: () => Date;
  #active = 0;

  constructor(options: ModelStoreOptions) {
    this.#options = options;
    this.#run = options.run ?? realRunner;
    this.#now = options.now ?? (() => new Date());
  }

  list(): ModelRecord[] {
    return [...this.#models.values()].map((model) => structuredClone(model.record));
  }

  /** Reading a model also marks it as recently used, so eviction takes models nobody is using. */
  get(id: string): ModelRecord {
    return structuredClone(this.#stored(id).record);
  }

  /** Path of the sliced file, for the print coordinator only. */
  slicedPath(id: string): string {
    const stored = this.#stored(id);
    if (stored.slicedPath === null) throw new ServiceError('INVALID_ARGUMENT', 'This model is not sliced yet; it cannot be printed.');
    return stored.slicedPath;
  }

  #stored(id: string): StoredModel {
    const stored = this.#models.get(id);
    if (stored === undefined) throw new ServiceError('INVALID_ARGUMENT', 'Unknown model id (models not used recently are deleted after 30 newer ones).');
    this.#models.delete(id);
    this.#models.set(id, stored);
    return stored;
  }

  async submit(input: { name: string; format: ModelFormat; content: string }): Promise<ModelRecord> {
    if (this.#active >= MAX_ACTIVE_SUBMITS) throw new ServiceError('CAPABILITY_UNAVAILABLE', 'Other models are still being processed; try again shortly.');
    this.#active += 1;
    try {
      const record = await this.#submit(input);
      await this.#evict();
      return record;
    } finally {
      this.#active -= 1;
    }
  }

  /** Delete the least recently used models beyond MAX_MODELS. */
  async #evict(): Promise<void> {
    while (this.#models.size > MAX_MODELS) {
      const oldest = this.#models.keys().next().value as string;
      this.#models.delete(oldest);
      await rm(join(this.#options.workDir, 'models', oldest), { recursive: true, force: true });
    }
  }

  async #submit(input: { name: string; format: ModelFormat; content: string }): Promise<ModelRecord> {
    const id = randomUUID();
    const name = safeName(input.name);
    const directory = join(this.#options.workDir, 'models', id);
    const record: ModelRecord = {
      id, name, format: input.format, createdAt: this.#now().toISOString(), sliced: false, sizeBytes: null, md5: null, slice: null, notes: [],
    };
    await mkdir(directory, { recursive: true, mode: 0o700 });
    let slicedPath: string | null = null;
    try {
      if (input.format === 'openscad') {
        if (input.content.length === 0 || input.content.length > MAX_OPENSCAD_CHARS) throw new ServiceError('INVALID_ARGUMENT', 'OpenSCAD source must be 1 to 200000 characters.');
        if (readsOtherFiles(input.content)) throw new ServiceError('INVALID_ARGUMENT', 'OpenSCAD source must be self-contained: include, use, import, surface, dxf functions and file= parameters are not allowed.');
        if (this.#options.openscad === null) throw new ServiceError('CAPABILITY_UNAVAILABLE', 'OpenSCAD rendering is not configured on the print server (config "openscad").');
        const source = join(directory, `${name}.scad`);
        const stl = join(directory, `${name}.stl`);
        await writeFile(source, input.content, { mode: 0o600 });
        await this.#tool(this.#options.openscad, ['-o', stl, source], directory, 'OpenSCAD');
        slicedPath = await this.#slice(stl, directory, name, record);
      } else {
        const bytes = Buffer.from(input.content, 'base64');
        if (bytes.length === 0 || bytes.length > MAX_BINARY_BYTES) throw new ServiceError('INVALID_ARGUMENT', 'File content must be base64 of 1 byte to 50 MiB.');
        const extension = input.format === 'gcode.3mf' ? 'gcode.3mf' : input.format;
        const file = join(directory, `${name}.${extension}`);
        await writeFile(file, bytes, { mode: 0o600 });
        slicedPath = input.format === 'gcode.3mf' ? file : await this.#slice(file, directory, name, record);
      }
      if (slicedPath !== null) {
        const archive = await readFile(slicedPath);
        try {
          record.slice = inspectSlicedFile(archive);
        } catch (error) {
          throw new ServiceError('INVALID_ARGUMENT', error instanceof ArchiveError ? error.message : 'The sliced file could not be inspected.');
        }
        record.sliced = true;
        record.sizeBytes = (await stat(slicedPath)).size;
        record.md5 = createHash('md5').update(archive).digest('hex');
      }
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
    this.#models.set(id, { record, slicedPath });
    return structuredClone(record);
  }

  async #slice(input: string, directory: string, name: string, record: ModelRecord): Promise<string | null> {
    if (this.#options.slicer === null) {
      record.notes.push('No slicer is configured on the print server, so this model cannot be printed. Send a sliced .gcode.3mf instead, or configure "slicer".');
      return null;
    }
    const output = join(directory, `${name}.gcode.3mf`);
    const args = expand(this.#options.slicer.args, { input, output, outputDir: directory });
    if (!this.#options.slicer.args.some((arg) => arg.includes('{input}')) || !this.#options.slicer.args.some((arg) => arg.includes('{output}') || arg.includes('{outputDir}'))) {
      throw new ServiceError('CAPABILITY_UNAVAILABLE', 'The slicer args must contain {input} and {output} (or {outputDir}).');
    }
    await this.#tool(this.#options.slicer, args, directory, 'Slicing');
    try {
      await stat(output);
    } catch {
      throw new ServiceError('CAPABILITY_UNAVAILABLE', 'The slicer finished but did not write the expected .gcode.3mf.');
    }
    return output;
  }

  async #tool(config: CommandConfig, args: string[], cwd: string, label: string): Promise<void> {
    const fullArgs = config.args.length > 0 && label === 'OpenSCAD' ? [...config.args, ...args] : args;
    try {
      await this.#run(config.command, fullArgs, { cwd, timeoutMs: config.timeoutSeconds * 1_000 });
    } catch (error) {
      const detail = error instanceof Error && error.message.length > 0 ? ` ${error.message}` : '';
      throw new ServiceError('CAPABILITY_UNAVAILABLE', `${label} failed.${detail}`);
    }
  }
}
