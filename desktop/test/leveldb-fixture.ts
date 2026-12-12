// Writes LevelDB files as LevelDB writes them, for the tests of the reader (src/main/leveldb.ts) and of Chromium's Local
// Storage (src/main/browser-storage.ts): logs of write batches, tables of prefix-compressed blocks, plain or Snappy,
// manifests of version edits, and CURRENT. Synthetic data only.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32c, maskCrc } from '../src/main/leveldb.ts';

const BLOCK = 32 * 1024;

export function varint(n: number | bigint): Buffer {
  let v = BigInt(n);
  const out: number[] = [];
  while (v >= 0x80n) {
    out.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

const prefixed = (b: Buffer): Buffer => Buffer.concat([varint(b.length), b]);
const bytes = (v: string | Buffer): Buffer => (typeof v === 'string' ? Buffer.from(v, 'latin1') : v);

/** Snappy's raw format, greedy: literals of every length form and copies of every kind, so the decoder meets them all. */
export function snappyCompress(input: Buffer): Buffer {
  const out: Buffer[] = [varint(input.length)];
  const literal = (from: number, to: number): void => {
    for (let pos = from; pos < to;) {
      const len = Math.min(to - pos, 70_000);
      const n = len - 1;
      if (n < 60) out.push(Buffer.from([n << 2]));
      else {
        const extra = n < 0x100 ? 1 : n < 0x10000 ? 2 : n < 0x1000000 ? 3 : 4;
        const head = Buffer.alloc(1 + extra);
        head[0] = (59 + extra) << 2;
        head.writeUIntLE(n, 1, extra);
        out.push(head);
      }
      out.push(input.subarray(pos, pos + len));
      pos += len;
    }
  };
  const copy = (offset: number, length: number): void => {
    for (let left = length; left > 0;) {
      if (left >= 4 && left <= 11 && offset < 2048) {
        out.push(Buffer.from([1 | ((left - 4) << 2) | ((offset >> 8) << 5), offset & 0xff]));
        return;
      }
      // Never leave a piece shorter than 4 for the one-byte form above, as Snappy's own encoder does.
      const len = left > 64 ? (left - 64 < 4 ? 60 : 64) : left;
      if (offset < 0x10000) {
        const b = Buffer.alloc(3);
        b[0] = 2 | ((len - 1) << 2);
        b.writeUInt16LE(offset, 1);
        out.push(b);
      } else {
        const b = Buffer.alloc(5);
        b[0] = 3 | ((len - 1) << 2);
        b.writeUInt32LE(offset, 1);
        out.push(b);
      }
      left -= len;
    }
  };
  const seen = new Map<number, number>();
  let start = 0;
  let i = 0;
  while (i + 4 <= input.length) {
    const key = input.readUInt32LE(i);
    const j = seen.get(key);
    seen.set(key, i);
    if (j === undefined) {
      i++;
      continue;
    }
    let len = 4;
    while (i + len < input.length && input[j + len] === input[i + len]) len++;
    literal(start, i);
    copy(i - j, len);
    i += len;
    start = i;
  }
  literal(start, input.length);
  return Buffer.concat(out);
}

/** A file in LevelDB's log format: records cut into fragments at 32 KiB block edges, blocks padded at their ends. */
export function logFile(records: Buffer[]): Buffer {
  const parts: Buffer[] = [];
  let used = 0;
  for (const record of records) {
    let left = record;
    let first = true;
    for (;;) {
      const room = BLOCK - used;
      if (room < 7) {
        parts.push(Buffer.alloc(room));
        used = 0;
        continue;
      }
      const len = Math.min(room - 7, left.length);
      const last = len === left.length;
      const type = first && last ? 1 : first ? 2 : last ? 4 : 3;
      const data = left.subarray(0, len);
      const header = Buffer.alloc(7);
      header.writeUInt32LE(maskCrc(crc32c(Buffer.concat([Buffer.from([type]), data]))), 0);
      header.writeUInt16LE(len, 4);
      header[6] = type;
      parts.push(header, data);
      used += 7 + len;
      left = left.subarray(len);
      first = false;
      if (last) break;
    }
  }
  return Buffer.concat(parts);
}

/** A write batch: a value for a key, or null to delete it. */
export function batch(sequence: number, ops: [key: string | Buffer, value: string | Buffer | null][]): Buffer {
  const head = Buffer.alloc(12);
  head.writeBigUInt64LE(BigInt(sequence), 0);
  head.writeUInt32LE(ops.length, 8);
  return Buffer.concat([head, ...ops.flatMap(([k, v]) => (v === null
    ? [Buffer.from([0]), prefixed(bytes(k))]
    : [Buffer.from([1]), prefixed(bytes(k)), prefixed(bytes(v))]))]);
}

export interface TableEntry {
  readonly key: string | Buffer;
  readonly sequence: number;
  /** null: a deletion. */
  readonly value: string | Buffer | null;
}

function internalKey(e: TableEntry): Buffer {
  const tag = Buffer.alloc(8);
  tag.writeBigUInt64LE((BigInt(e.sequence) << 8n) | (e.value === null ? 0n : 1n));
  return Buffer.concat([bytes(e.key), tag]);
}

/** LevelDB's order of internal keys: the user key ascending, then the newest first. */
function compareInternal(a: Buffer, z: Buffer): number {
  const c = Buffer.compare(a.subarray(0, a.length - 8), z.subarray(0, z.length - 8));
  if (c !== 0) return c;
  const ta = a.readBigUInt64LE(a.length - 8);
  const tz = z.readBigUInt64LE(z.length - 8);
  return ta > tz ? -1 : ta < tz ? 1 : 0;
}

function blockOf(entries: [Buffer, Buffer][], interval = 4): Buffer {
  const parts: Buffer[] = [];
  const restarts: number[] = [];
  let size = 0;
  let last: Buffer = Buffer.alloc(0);
  entries.forEach(([key, value], i) => {
    let shared = 0;
    if (i % interval === 0) restarts.push(size);
    else while (shared < last.length && shared < key.length && last[shared] === key[shared]) shared++;
    const piece = Buffer.concat([varint(shared), varint(key.length - shared), varint(value.length), key.subarray(shared), value]);
    parts.push(piece);
    size += piece.length;
    last = key;
  });
  if (restarts.length === 0) restarts.push(0);
  const tail = Buffer.alloc(4 * restarts.length + 4);
  restarts.forEach((r, i) => tail.writeUInt32LE(r, 4 * i));
  tail.writeUInt32LE(restarts.length, 4 * restarts.length);
  return Buffer.concat([...parts, tail]);
}

/** A table file (`.ldb`): data blocks of `perBlock` entries, Snappy where it saves, an index, an empty metaindex. */
export function tableFile(entries: readonly TableEntry[], o: { compress?: boolean; perBlock?: number } = {}): Buffer {
  const sorted = entries.map((e) => ({ key: internalKey(e), value: e.value === null ? Buffer.alloc(0) : bytes(e.value) }))
    .sort((a, z) => compareInternal(a.key, z.key));
  const parts: Buffer[] = [];
  let offset = 0;
  const write = (contents: Buffer, compress: boolean): Buffer => {
    let data: Buffer = contents;
    let type = 0;
    if (compress) {
      const c = snappyCompress(contents);
      if (c.length < contents.length - contents.length / 8) {
        data = c;
        type = 1;
      }
    }
    const trailer = Buffer.alloc(5);
    trailer[0] = type;
    trailer.writeUInt32LE(maskCrc(crc32c(Buffer.concat([data, Buffer.from([type])]))), 1);
    const handle = Buffer.concat([varint(offset), varint(data.length)]);
    parts.push(data, trailer);
    offset += data.length + 5;
    return handle;
  };
  const per = o.perBlock ?? 16;
  const index: [Buffer, Buffer][] = [];
  for (let i = 0; i < sorted.length; i += per) {
    const chunk = sorted.slice(i, i + per);
    index.push([chunk[chunk.length - 1]!.key, write(blockOf(chunk.map((c) => [c.key, c.value])), o.compress ?? true)]);
  }
  const metaindex = write(blockOf([]), false);
  const indexHandle = write(blockOf(index, 1), false);
  const footer = Buffer.alloc(48);
  Buffer.concat([metaindex, indexHandle]).copy(footer, 0);
  footer.writeBigUInt64LE(0xdb4775248b80fb57n, 40);
  parts.push(footer);
  return Buffer.concat(parts);
}

export interface Edit {
  readonly comparator?: string;
  readonly logNumber?: number;
  readonly prevLogNumber?: number;
  readonly nextFile?: number;
  readonly lastSequence?: number;
  readonly deleted?: readonly (readonly [level: number, file: number])[];
  readonly added?: readonly { level: number; file: number; size: number }[];
}

/** A manifest: its version edits, one record each. */
export function manifestFile(edits: readonly Edit[]): Buffer {
  return logFile(edits.map((e) => {
    const parts: Buffer[] = [];
    if (e.comparator !== undefined) parts.push(varint(1), prefixed(Buffer.from(e.comparator)));
    if (e.logNumber !== undefined) parts.push(varint(2), varint(e.logNumber));
    if (e.nextFile !== undefined) parts.push(varint(3), varint(e.nextFile));
    if (e.lastSequence !== undefined) parts.push(varint(4), varint(e.lastSequence));
    if (e.prevLogNumber !== undefined) parts.push(varint(9), varint(e.prevLogNumber));
    for (const [level, file] of e.deleted ?? []) parts.push(varint(6), varint(level), varint(file));
    for (const a of e.added ?? []) {
      parts.push(varint(7), varint(a.level), varint(a.file), varint(a.size), prefixed(Buffer.from('a')), prefixed(Buffer.from('z')));
    }
    return Buffer.concat(parts);
  }));
}

export interface Database {
  readonly tables?: readonly { file: number; entries: readonly TableEntry[]; compress?: boolean; ext?: 'ldb' | 'sst' }[];
  readonly logs?: readonly { file: number; batches: readonly Buffer[] }[];
  readonly logNumber: number;
  readonly prevLogNumber?: number;
  /** Edits after the one that adds the tables. */
  readonly edits?: readonly Edit[];
}

/** A database in `dir`: its tables, its logs, a manifest that adds the tables, and CURRENT naming it. */
export function writeDatabase(dir: string, d: Database): void {
  mkdirSync(dir, { recursive: true });
  const added = (d.tables ?? []).map((t) => {
    const file = tableFile(t.entries, { compress: t.compress });
    writeFileSync(join(dir, `${String(t.file).padStart(6, '0')}.${t.ext ?? 'ldb'}`), file);
    return { level: 0, file: t.file, size: file.length };
  });
  for (const l of d.logs ?? []) writeFileSync(join(dir, `${String(l.file).padStart(6, '0')}.log`), logFile([...l.batches]));
  writeFileSync(join(dir, 'MANIFEST-000001'), manifestFile([
    { comparator: 'leveldb.BytewiseComparator' },
    { logNumber: d.logNumber, prevLogNumber: d.prevLogNumber ?? 0, nextFile: 100, lastSequence: 1000, added },
    ...(d.edits ?? []),
  ]));
  writeFileSync(join(dir, 'CURRENT'), 'MANIFEST-000001\n');
}

// ── Chromium's Local Storage ──────────────────────────────────────────────────────────────────────────────────

/** A string as Chromium keeps it: Latin-1 behind a 1 when it fits, else UTF-16LE behind a 0. */
export function chromiumBytes(text: string): Buffer {
  return /^[\x00-\xff]*$/.test(text)
    ? Buffer.concat([Buffer.from([1]), Buffer.from(text, 'latin1')])
    : Buffer.concat([Buffer.from([0]), Buffer.from(text, 'utf16le')]);
}

/** The LevelDB key of an origin's Local Storage key. */
export function chromiumKey(origin: string, key: string): Buffer {
  return Buffer.concat([Buffer.from(`_${origin}\0`, 'latin1'), chromiumBytes(key)]);
}
