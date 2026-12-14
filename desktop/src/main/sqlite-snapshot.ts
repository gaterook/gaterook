// Reading another program's SQLite database (docs/coding-agents.md §6.8, "Sign-ins from your browser") without opening
// its file with SQLite and without copying it: main reads the bytes through one handle and opens them as a database in
// memory. A browser keeps its databases open, Chromium in exclusive locking mode, and a copy made with macOS's
// copyfile(3) takes the file's attributes along; a read needs none of that, and no byte of the database reaches the disk.
//
// - A rollback-journal database is taken only when no write was under way: before and after the read its journal holds
//   no transaction (no file, an empty one, or one with a zeroed header) and the file itself didn't change. Otherwise it
//   is read again, a few times.
// - A WAL database is its file with the pages of the WAL's committed transactions laid over it. A frame counts only with
//   the WAL's salts and a running checksum that matches, as SQLite itself decides; frames after the last commit are left
//   out.
// - The bytes are untrusted: SQLite opens them in defensive mode, without trusted schema, checking cell sizes and read
//   only, and a database with anything but tables and indexes (a view, a trigger, a virtual table) is refused.
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';

const HEADER = Buffer.from('SQLite format 3\0', 'latin1');
const JOURNAL_MAGIC = Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]);
/** With 1 added, a WAL whose checksums read big-endian words. */
const WAL_MAGIC = 0x377f0682;
const WAL_VERSION = 3007000;
/** How long to wait before reading again a database that was written meanwhile. */
const RETRY_MS = [50, 150, 400];
/**
 * A database is a file of the program's own folder: the handle never follows a link, and never waits on a pipe put in
 * a file's place (opening one blocks until it has a writer).
 */
const OPEN = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export type SnapshotReason = 'changing' | 'too-large' | 'not-a-file' | 'not-sqlite' | 'layout';

/** Why a database wasn't read; the caller says it in the words of the program it belongs to. */
export class SnapshotError extends Error {
  readonly reason: SnapshotReason;

  constructor(reason: SnapshotReason, message: string) {
    super(message);
    this.reason = reason;
  }
}

export interface SnapshotOptions {
  /** The most bytes the database, its WAL and the two together may each have. */
  readonly maxBytes: number;
  /** How many reads a database that keeps changing gets. */
  readonly attempts?: number;
  /** For tests: runs between reading the bytes and checking that nothing changed meanwhile. */
  readonly afterRead?: () => void;
}

/**
 * Runs `use` on the database in `file`, as one committed state opened read only in memory. A database that is written
 * while it is read is read again; one that keeps changing ends in a `changing` SnapshotError.
 */
export async function withSnapshot<T>(file: string, o: SnapshotOptions, use: (db: DatabaseSync) => T): Promise<T> {
  const attempts = Math.max(1, o.attempts ?? RETRY_MS.length + 1);
  for (let attempt = 1; ; attempt++) {
    const image = readOnce(file, o);
    if (image) {
      let db: DatabaseSync | null = null;
      try {
        db = openImage(image);
        return use(db);
      } catch (e) {
        // A state read across a write that slipped past the checks: SQLite finds it damaged. One more read settles it:
        // a file that is damaged stays so.
        if (!damaged(e) || attempt >= Math.min(2, attempts)) throw e;
      } finally {
        db?.close();
      }
    } else if (attempt >= attempts) {
      throw new SnapshotError('changing', 'The database kept changing while GateRook read it.');
    }
    await sleep(RETRY_MS[Math.min(attempt, RETRY_MS.length) - 1] ?? 0);
  }
}

/** A handle on `file`, which must be a regular file. */
function open(file: string, what: string): number {
  const fd = openSync(file, OPEN);
  try {
    if (!fstatSync(fd).isFile()) throw new SnapshotError('not-a-file', `The ${what} is not a file.`);
    return fd;
  } catch (e) {
    closeSync(fd);
    throw e;
  }
}

function missing(e: unknown): boolean {
  return (e as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

/** Up to `size` bytes from the start of `fd`: fewer when the file shrank meanwhile. */
function readAll(fd: number, size: number): Buffer {
  const out = Buffer.alloc(size);
  let at = 0;
  while (at < size) {
    const n = readSync(fd, out, at, size - at, at);
    if (n === 0) break;
    at += n;
  }
  return at === size ? out : out.subarray(0, at);
}

/** Whether the rollback journal beside `file` holds a transaction: a write under way, or one a crash left behind. */
function journalActive(file: string): boolean {
  let fd: number;
  try {
    fd = open(`${file}-journal`, 'journal');
  } catch (e) {
    if (missing(e)) return false;
    throw e;
  }
  try {
    const head = Buffer.alloc(JOURNAL_MAGIC.length);
    return readSync(fd, head, 0, head.length, 0) === head.length && head.equals(JOURNAL_MAGIC);
  } finally {
    closeSync(fd);
  }
}

/** The WAL beside `file`, or null when there is none. */
function readWal(file: string, maxBytes: number): Buffer | null {
  let fd: number;
  try {
    fd = open(`${file}-wal`, 'WAL');
  } catch (e) {
    if (missing(e)) return null;
    throw e;
  }
  try {
    const st = fstatSync(fd);
    if (st.size > maxBytes) throw new SnapshotError('too-large', 'The WAL is larger than GateRook reads.');
    // A frame being appended meanwhile fails its checksum and is left out.
    return readAll(fd, st.size);
  } finally {
    closeSync(fd);
  }
}

/**
 * The bytes of the database as one committed state, or null when it was written while they were read: its journal held
 * a transaction at the start or the end, or the file changed in between. A WAL changing meanwhile needs no check: its
 * frames carry their own.
 */
function readOnce(file: string, o: SnapshotOptions): Buffer | null {
  const fd = open(file, 'database');
  try {
    const before = fstatSync(fd, { bigint: true });
    if (before.size > BigInt(o.maxBytes)) throw new SnapshotError('too-large', 'The database is larger than GateRook reads.');
    if (journalActive(file)) return null;
    const main = readAll(fd, Number(before.size));
    let wal: Buffer | null = null;
    let image: Buffer | null = null;
    try {
      wal = readWal(file, o.maxBytes);
      o.afterRead?.();
      const busy = journalActive(file);
      const after = fstatSync(fd, { bigint: true });
      if (busy || main.length !== Number(before.size) || after.size !== before.size || after.mtimeNs !== before.mtimeNs
        || after.ctimeNs !== before.ctimeNs) {
        return null;
      }
      image = wal ? applyWal(main, wal, o.maxBytes) : main;
      return image;
    } finally {
      // Only the bytes handed on stay: openImage zeroes those.
      wal?.fill(0);
      if (image !== main) main.fill(0);
    }
  } finally {
    closeSync(fd);
  }
}

/** SQLite's WAL checksum of `b[from, to)`, carried on from `s0` and `s1`. */
function checksum(b: Buffer, from: number, to: number, s0: number, s1: number, bigEndian: boolean): [number, number] {
  for (let i = from; i < to; i += 8) {
    s0 = (s0 + (bigEndian ? b.readUInt32BE(i) : b.readUInt32LE(i)) + s1) >>> 0;
    s1 = (s1 + (bigEndian ? b.readUInt32BE(i + 4) : b.readUInt32LE(i + 4)) + s0) >>> 0;
  }
  return [s0, s1];
}

/**
 * `main` with the pages of the WAL's committed transactions laid over it, or `main` itself when the WAL holds no commit.
 * A frame counts only with the WAL's salts and a matching running checksum, as SQLite decides; the frames after the last
 * commit, or from the first frame that doesn't count, are left out.
 */
export function applyWal(main: Buffer, wal: Buffer, maxBytes: number): Buffer {
  if (wal.length < 32) return main;
  const magic = wal.readUInt32BE(0);
  if ((magic & ~1) >>> 0 !== WAL_MAGIC || wal.readUInt32BE(4) !== WAL_VERSION) return main;
  const bigEndian = (magic & 1) === 1;
  const pageSize = wal.readUInt32BE(8);
  if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) return main;
  let [s0, s1] = checksum(wal, 0, 24, 0, 0, bigEndian);
  if (s0 !== wal.readUInt32BE(24) || s1 !== wal.readUInt32BE(28)) return main;
  if (main.length >= 100 && (main.readUInt16BE(16) === 1 ? 65536 : main.readUInt16BE(16)) !== pageSize) {
    throw new SnapshotError('not-sqlite', 'The WAL\'s pages are not the size of the database\'s.');
  }
  const frame = 24 + pageSize;
  /** Page number → where its newest committed content starts in the WAL. */
  const pages = new Map<number, number>();
  const pending: [number, number][] = [];
  let count = 0;
  for (let at = 32; at + frame <= wal.length; at += frame) {
    if (wal.compare(wal, 16, 24, at + 8, at + 16) !== 0) break;
    [s0, s1] = checksum(wal, at, at + 8, s0, s1, bigEndian);
    [s0, s1] = checksum(wal, at + 24, at + frame, s0, s1, bigEndian);
    if (s0 !== wal.readUInt32BE(at + 16) || s1 !== wal.readUInt32BE(at + 20)) break;
    const page = wal.readUInt32BE(at);
    if (page === 0) break;
    pending.push([page, at + 24]);
    const commit = wal.readUInt32BE(at + 4);
    if (commit > 0) {
      for (const [p, data] of pending) pages.set(p, data);
      pending.length = 0;
      count = commit;
    }
  }
  if (count === 0) return main;
  if (count * pageSize > maxBytes) throw new SnapshotError('too-large', 'The database is larger than GateRook reads.');
  const out = Buffer.alloc(count * pageSize);
  main.copy(out, 0, 0, Math.min(main.length, out.length));
  for (const [p, data] of pages) if (p <= count) wal.copy(out, (p - 1) * pageSize, data, data + pageSize);
  return out;
}

/** SQLite's SQLITE_CORRUPT and SQLITE_NOTADB, with their extended codes. */
function damaged(e: unknown): boolean {
  const code = (e as { errcode?: unknown } | null)?.errcode;
  return typeof code === 'number' && ((code & 0xff) === 11 || (code & 0xff) === 26);
}

/** A database in memory, read only, with `image`'s contents; `image` is zeroed. */
function openImage(image: Buffer): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  try {
    db.enableDefensive(true);
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA cell_size_check = ON; PRAGMA temp_store = MEMORY');
    // An empty file is an empty database.
    if (image.length > 0) {
      if (image.length < 100 || !image.subarray(0, HEADER.length).equals(HEADER)) {
        throw new SnapshotError('not-sqlite', 'The file is not an SQLite database.');
      }
      // A WAL database's header says so (2); in memory it is one without a WAL (1).
      if (image[18] === 2) image[18] = 1;
      if (image[19] === 2) image[19] = 1;
      db.deserialize(image);
    }
    db.exec('PRAGMA query_only = ON');
    if (!plainLayout(db)) throw new SnapshotError('layout', 'The database holds more than tables and indexes.');
    return db;
  } catch (e) {
    db.close();
    throw e;
  } finally {
    image.fill(0);
  }
}

/** Only tables and indexes: another program's view, trigger or virtual table never runs here. */
function plainLayout(db: DatabaseSync): boolean {
  const rows = db.prepare('SELECT type, name, sql FROM main.sqlite_master').all() as { type: unknown; name: unknown; sql: unknown }[];
  return rows.every((r) => (typeof r.sql === 'string'
    ? (r.type === 'table' && /^CREATE TABLE /i.test(r.sql)) || (r.type === 'index' && /^CREATE (?:UNIQUE )?INDEX /i.test(r.sql))
    : r.sql === null && r.type === 'index' && typeof r.name === 'string' && r.name.startsWith('sqlite_autoindex_')));
}
