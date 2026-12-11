// A reader of LevelDB databases, enough for Chromium's Local Storage (browser-storage.ts). It reads a database another
// program may have open, without writing anything: `CURRENT` names the manifest, the manifest's edits name the live
// table files and the first write-ahead log still needed, and the logs from there hold what came after. For each key
// the entry with the highest sequence number wins; a deletion wins too, and the key is gone.
//
// - Formats: the log format (32 KiB blocks of checksummed fragments) for the manifest and the logs, write batches in
//   the logs, and tables with Snappy-compressed or plain blocks. Checksums are CRC32C, masked as LevelDB masks them.
// - A table, a manifest or a batch that doesn't parse is an error: the reader never guesses. A log's damaged or
//   unfinished record (a write in progress at its end) is skipped, as LevelDB's own recovery skips it.
// - A file the browser removes while it is read (a compaction) makes the whole read start again, a few times.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** The database isn't one this reader can read: its message says what, never a value. */
export class LevelDbError extends Error {}

/** A file went away during the read: the database changed under it. */
class Changed extends Error {}

const BLOCK = 32 * 1024;
const HEADER = 7;
const TABLE_MAGIC = 0xdb4775248b80fb57n;
const MAX_FILES = 4000;
const MAX_TOTAL = 512 * 1024 * 1024;
/** One uncompressed block at most: LevelDB's are 4 KiB, more only for one large value. */
const MAX_BLOCK = 64 * 1024 * 1024;
const ATTEMPTS = 3;

// ── Checksums and Snappy ───────────────────────────────────────────────────────────────────────────────────────

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x82f63b78 : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

/** CRC32C (Castagnoli) of `bytes`. */
export function crc32c(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** LevelDB stores a CRC masked, so that a CRC of data that holds CRCs differs from them. */
export function unmaskCrc(masked: number): number {
  const rot = (masked - 0xa282ead8) >>> 0;
  return ((rot >>> 17) | (rot << 15)) >>> 0;
}

export function maskCrc(crc: number): number {
  return ((((crc >>> 15) | (crc << 17)) >>> 0) + 0xa282ead8) >>> 0;
}

/** Snappy's raw format, as LevelDB and Firefox's Local Storage use it. */
export function snappyUncompress(input: Uint8Array, max = MAX_BLOCK): Buffer {
  const bad = (): LevelDbError => new LevelDbError('A compressed block is damaged.');
  let ip = 0;
  let length = 0;
  for (let shift = 0; ; shift += 7) {
    if (ip >= input.length || shift > 28) throw bad();
    const b = input[ip++]!;
    length += (b & 0x7f) * 2 ** shift;
    if (b < 0x80) break;
  }
  if (length > max) throw new LevelDbError('A compressed block is larger than GateRook reads.');
  const out = Buffer.alloc(length);
  let op = 0;
  while (ip < input.length) {
    const tag = input[ip++]!;
    const kind = tag & 3;
    if (kind === 0) {
      let len = tag >>> 2;
      if (len >= 60) {
        const bytes = len - 59;
        if (ip + bytes > input.length) throw bad();
        len = 0;
        for (let i = 0; i < bytes; i++) len += input[ip + i]! * 2 ** (8 * i);
        ip += bytes;
      }
      len += 1;
      if (ip + len > input.length || op + len > length) throw bad();
      out.set(input.subarray(ip, ip + len), op);
      ip += len;
      op += len;
      continue;
    }
    let len: number;
    let offset: number;
    if (kind === 1) {
      if (ip >= input.length) throw bad();
      len = ((tag >>> 2) & 7) + 4;
      offset = ((tag >>> 5) << 8) | input[ip++]!;
    } else if (kind === 2) {
      if (ip + 2 > input.length) throw bad();
      len = (tag >>> 2) + 1;
      offset = input[ip]! | (input[ip + 1]! << 8);
      ip += 2;
    } else {
      if (ip + 4 > input.length) throw bad();
      len = (tag >>> 2) + 1;
      offset = (input[ip]! | (input[ip + 1]! << 8) | (input[ip + 2]! << 16)) + input[ip + 3]! * 2 ** 24;
      ip += 4;
    }
    if (offset === 0 || offset > op || op + len > length) throw bad();
    // Byte by byte: a copy may overlap what it writes (a run of one byte).
    for (let i = 0; i < len; i++, op++) out[op] = out[op - offset]!;
  }
  if (op !== length) throw bad();
  return out;
}

// ── Parsing ────────────────────────────────────────────────────────────────────────────────────────────────────

const malformed = (what: string): LevelDbError => new LevelDbError(`${what} has a form GateRook doesn't know.`);

class Reader {
  readonly buf: Buffer;
  readonly end: number;
  readonly what: string;
  pos: number;
  constructor(buf: Buffer, pos = 0, end = buf.length, what = 'The database') {
    this.buf = buf;
    this.pos = pos;
    this.end = end;
    this.what = what;
  }

  done(): boolean {
    return this.pos >= this.end;
  }

  byte(): number {
    if (this.pos >= this.end) throw malformed(this.what);
    return this.buf[this.pos++]!;
  }

  varint(): number {
    let n = 0;
    for (let shift = 0; shift <= 63; shift += 7) {
      const b = this.byte();
      n += (b & 0x7f) * 2 ** shift;
      if (b < 0x80) {
        if (!Number.isSafeInteger(n)) throw malformed(this.what);
        return n;
      }
    }
    throw malformed(this.what);
  }

  bytes(n: number): Buffer {
    if (n < 0 || this.pos + n > this.end) throw malformed(this.what);
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  prefixed(): Buffer {
    return this.bytes(this.varint());
  }
}

/** The records of a file in the log format. A damaged or unfinished record is skipped with the rest of its block. */
export function* logRecords(buf: Buffer): Generator<Buffer> {
  let pending: Buffer[] | null = null;
  let off = 0;
  while (off < buf.length) {
    const blockEnd = Math.min(buf.length, (Math.floor(off / BLOCK) + 1) * BLOCK);
    if (blockEnd - off < HEADER) {
      off = blockEnd;
      continue;
    }
    const crc = buf.readUInt32LE(off);
    const length = buf.readUInt16LE(off + 4);
    const type = buf[off + 6]!;
    const start = off + HEADER;
    const end = start + length;
    if (type === 0 || end > blockEnd || unmaskCrc(crc) !== crc32c(buf.subarray(off + 6, end))) {
      pending = null;
      off = blockEnd;
      continue;
    }
    const data = buf.subarray(start, end);
    off = end;
    if (type === 1) {
      pending = null;
      yield data;
    } else if (type === 2) {
      pending = [data];
    } else if (type === 3) {
      pending?.push(data);
    } else if (type === 4) {
      if (pending) {
        pending.push(data);
        yield Buffer.concat(pending);
      }
      pending = null;
    } else {
      pending = null;
    }
  }
}

/** What the manifest's edits leave: the live table files and the first log still needed. */
export interface Manifest {
  readonly tables: number[];
  readonly logNumber: number;
  readonly prevLogNumber: number;
}

export function parseManifest(buf: Buffer): Manifest {
  const live = new Set<number>();
  let logNumber = 0;
  let prevLogNumber = 0;
  let edits = 0;
  for (const record of logRecords(buf)) {
    edits++;
    const r = new Reader(record, 0, record.length, 'The manifest');
    while (!r.done()) {
      const tag = r.varint();
      switch (tag) {
        case 1: r.prefixed(); break;
        case 2: logNumber = r.varint(); break;
        case 3: r.varint(); break;
        case 4: r.varint(); break;
        case 5: r.varint(); r.prefixed(); break;
        case 6: r.varint(); live.delete(r.varint()); break;
        case 7: r.varint(); live.add(r.varint()); r.varint(); r.prefixed(); r.prefixed(); break;
        case 9: prevLogNumber = r.varint(); break;
        default: throw malformed('The manifest');
      }
    }
  }
  if (edits === 0) throw malformed('The manifest');
  return { tables: [...live].sort((a, z) => a - z), logNumber, prevLogNumber };
}

/** One entry of the database: a value, or a deletion (null). */
export type Put = (key: Buffer, sequence: bigint, value: Buffer | null) => void;

/** The entries of one write batch of a log. */
export function parseBatch(record: Buffer, put: Put): void {
  if (record.length < 12) throw malformed('A log');
  let sequence = record.readBigUInt64LE(0);
  const count = record.readUInt32LE(8);
  const r = new Reader(record, 12, record.length, 'A log');
  for (let i = 0; i < count; i++) {
    const tag = r.byte();
    if (tag === 1) {
      const key = r.prefixed();
      put(key, sequence, r.prefixed());
    } else if (tag === 0) {
      put(r.prefixed(), sequence, null);
    } else {
      throw malformed('A log');
    }
    sequence++;
  }
}

/** A block of a table, checked and uncompressed. */
function block(file: Buffer, offset: number, size: number): Buffer {
  if (offset + size + 5 > file.length) throw malformed('A table');
  const type = file[offset + size]!;
  const crc = file.readUInt32LE(offset + size + 1);
  if (unmaskCrc(crc) !== crc32c(file.subarray(offset, offset + size + 1))) throw new LevelDbError('A table of the database is damaged.');
  const raw = file.subarray(offset, offset + size);
  if (type === 0) return raw;
  if (type === 1) return snappyUncompress(raw);
  throw new LevelDbError('A table of the database uses a compression GateRook doesn\'t know.');
}

/** The entries of a block: keys share prefixes with the entry before. */
function* entries(b: Buffer): Generator<[Buffer, Buffer]> {
  if (b.length < 4) throw malformed('A table');
  const restarts = b.readUInt32LE(b.length - 4);
  const limit = b.length - 4 - restarts * 4;
  if (limit < 0) throw malformed('A table');
  const r = new Reader(b, 0, limit, 'A table');
  let key = Buffer.alloc(0);
  while (!r.done()) {
    const shared = r.varint();
    const own = r.varint();
    const valueLength = r.varint();
    if (shared > key.length) throw malformed('A table');
    key = Buffer.concat([key.subarray(0, shared), r.bytes(own)]);
    yield [key, r.bytes(valueLength)];
  }
}

/** The entries of a table file: internal keys end with 8 bytes of sequence number and type. */
export function parseTable(file: Buffer, put: Put): void {
  if (file.length < 48) throw malformed('A table');
  const footer = new Reader(file, file.length - 48, file.length - 8, 'A table');
  if (file.readBigUInt64LE(file.length - 8) !== TABLE_MAGIC) throw malformed('A table');
  footer.varint();
  footer.varint();
  const indexOffset = footer.varint();
  const indexSize = footer.varint();
  for (const [, handle] of entries(block(file, indexOffset, indexSize))) {
    const h = new Reader(handle, 0, handle.length, 'A table');
    const data = block(file, h.varint(), h.varint());
    for (const [internal, value] of entries(data)) {
      if (internal.length < 8) throw malformed('A table');
      const tag = internal.readBigUInt64LE(internal.length - 8);
      const type = Number(tag & 0xffn);
      const key = internal.subarray(0, internal.length - 8);
      if (type === 1) put(key, tag >> 8n, value);
      else if (type === 0) put(key, tag >> 8n, null);
      else throw malformed('A table');
    }
  }
}

// ── The database ───────────────────────────────────────────────────────────────────────────────────────────────

export interface ReadOptions {
  /** Which keys to keep: their values, or only whether they are there (a count needs no value). */
  readonly want: (key: Buffer) => 'value' | 'presence' | false;
}

interface Best {
  sequence: bigint;
  value: Buffer | null;
  present: boolean;
}

function readFile(file: string): Buffer {
  try {
    return readFileSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new Changed();
    throw e;
  }
}

function readOnce(dir: string, o: ReadOptions): Map<string, Buffer | null> {
  let current: string;
  try {
    current = readFileSync(join(dir, 'CURRENT'), 'latin1');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new LevelDbError('The database has no CURRENT file.');
    throw e;
  }
  const name = /^(MANIFEST-\d{1,20})\n?$/.exec(current)?.[1];
  if (!name) throw malformed('The database');
  const manifest = parseManifest(readFile(join(dir, name)));
  const names = readdirSync(dir);
  const logs = names.flatMap((n) => {
    const m = /^(\d{1,20})\.log$/.exec(n);
    const number = m ? Number(m[1]) : NaN;
    return Number.isSafeInteger(number) && (number >= manifest.logNumber || number === manifest.prevLogNumber) ? [n] : [];
  });
  const tables = manifest.tables.map((n) => {
    const base = String(n).padStart(6, '0');
    const found = [`${base}.ldb`, `${base}.sst`].find((f) => names.includes(f));
    if (!found) throw new Changed();
    return found;
  });
  const files = [...tables, ...logs];
  if (files.length > MAX_FILES) throw new LevelDbError('The database has more files than GateRook reads.');
  let total = 0;
  for (const f of files) {
    try {
      total += statSync(join(dir, f)).size;
    } catch {
      throw new Changed();
    }
  }
  if (total > MAX_TOTAL) throw new LevelDbError('The database is larger than GateRook reads.');

  const best = new Map<string, Best>();
  const put: Put = (key, sequence, value) => {
    const want = o.want(key);
    if (!want) return;
    const id = key.toString('latin1');
    const known = best.get(id);
    if (known && known.sequence >= sequence) return;
    best.set(id, { sequence, present: value !== null, value: value !== null && want === 'value' ? Buffer.from(value) : null });
  };
  for (const t of tables) parseTable(readFile(join(dir, t)), put);
  for (const l of logs) {
    for (const record of logRecords(readFile(join(dir, l)))) parseBatch(record, put);
  }
  const out = new Map<string, Buffer | null>();
  for (const [id, b] of best) if (b.present) out.set(id, b.value);
  return out;
}

/**
 * Every live key of the LevelDB database in `dir` that `want` takes, by its bytes as a latin1 string: its value, or
 * null where only its presence was asked for.
 */
export function readLevelDb(dir: string, o: ReadOptions): Map<string, Buffer | null> {
  for (let attempt = 1; ; attempt++) {
    try {
      return readOnce(dir, o);
    } catch (e) {
      if (!(e instanceof Changed)) throw e;
      if (attempt >= ATTEMPTS) throw new LevelDbError('The database kept changing while GateRook read it.');
    }
  }
}
