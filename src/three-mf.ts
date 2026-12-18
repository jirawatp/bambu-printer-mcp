import { inflateRawSync } from 'node:zlib';

/**
 * Minimal read-only inspection of a sliced Bambu 3MF (a ZIP archive): list entry names and read
 * small metadata entries. It never extracts files to disk.
 */

export interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  localOffset: number;
}

export class ArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArchiveError';
  }
}

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

export function listZipEntries(archive: Buffer): ZipEntry[] {
  const searchStart = Math.max(0, archive.length - 65_557);
  let eocd = -1;
  for (let index = archive.length - 22; index >= searchStart; index -= 1) {
    if (archive.readUInt32LE(index) === EOCD) {
      eocd = index;
      break;
    }
  }
  if (eocd < 0) throw new ArchiveError('Not a ZIP/3MF archive.');
  const count = archive.readUInt16LE(eocd + 10);
  let offset = archive.readUInt32LE(eocd + 16);
  const entries: ZipEntry[] = [];
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > archive.length || archive.readUInt32LE(offset) !== CENTRAL) throw new ArchiveError('Corrupt ZIP central directory.');
    const nameLength = archive.readUInt16LE(offset + 28);
    const extraLength = archive.readUInt16LE(offset + 30);
    const commentLength = archive.readUInt16LE(offset + 32);
    if (offset + 46 + nameLength > archive.length) throw new ArchiveError('Corrupt ZIP central directory.');
    entries.push({
      method: archive.readUInt16LE(offset + 10),
      compressedSize: archive.readUInt32LE(offset + 20),
      size: archive.readUInt32LE(offset + 24),
      name: archive.toString('utf8', offset + 46, offset + 46 + nameLength),
      localOffset: archive.readUInt32LE(offset + 42),
    });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** Read one entry's bytes (stored or deflated), refusing anything larger than `maxBytes`. */
export function readZipEntry(archive: Buffer, entry: ZipEntry, maxBytes = 1_048_576): Buffer {
  if (entry.size > maxBytes || entry.compressedSize === 0xffff_ffff) throw new ArchiveError('Archive entry is too large to inspect.');
  const local = entry.localOffset;
  if (local + 30 > archive.length || archive.readUInt32LE(local) !== LOCAL) throw new ArchiveError('Corrupt ZIP local header.');
  const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
  const data = archive.subarray(start, start + entry.compressedSize);
  if (data.length !== entry.compressedSize) throw new ArchiveError('Truncated ZIP entry.');
  if (entry.method === 0) return Buffer.from(data);
  if (entry.method === 8) {
    try {
      return inflateRawSync(data, { maxOutputLength: maxBytes });
    } catch {
      throw new ArchiveError('Archive entry could not be decompressed.');
    }
  }
  throw new ArchiveError('Unsupported ZIP compression method.');
}

export interface SlicedFileInfo {
  plates: number[];
  printerModelId: string | null;
  nozzleDiameters: string | null;
}

/**
 * Check that an archive is a sliced Bambu 3MF: it must contain at least one
 * Metadata/plate_N.gcode entry. The printer model id and nozzle diameter are read from
 * Metadata/slice_info.config when present, so they can be compared with the target printer.
 */
export function inspectSlicedFile(archive: Buffer): SlicedFileInfo {
  const entries = listZipEntries(archive);
  const plates = entries
    .map((entry) => /^Metadata\/plate_(\d{1,3})\.gcode$/.exec(entry.name)?.[1])
    .filter((value): value is string => value !== undefined)
    .map(Number)
    .sort((a, b) => a - b);
  if (plates.length === 0) throw new ArchiveError('This 3MF is not sliced: it has no Metadata/plate_N.gcode. Slice it (export "plate sliced file") first.');
  let printerModelId: string | null = null;
  let nozzleDiameters: string | null = null;
  const info = entries.find((entry) => entry.name === 'Metadata/slice_info.config');
  if (info !== undefined) {
    try {
      const xml = readZipEntry(archive, info).toString('utf8');
      printerModelId = /key="printer_model_id"\s+value="([^"]{0,64})"/.exec(xml)?.[1] ?? null;
      nozzleDiameters = /key="nozzle_diameters?"\s+value="([^"]{0,64})"/.exec(xml)?.[1] ?? null;
    } catch {
      // Metadata is informative only; a missing or unreadable entry leaves the fields null.
    }
  }
  return { plates, printerModelId, nozzleDiameters };
}
