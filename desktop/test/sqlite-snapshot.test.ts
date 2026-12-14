import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { SnapshotError, withSnapshot } from '../src/main/sqlite-snapshot.ts';

const MAX = 64 * 1024 * 1024;

function tempDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'gw-snapshot-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const values = (db: DatabaseSync): unknown[] => (db.prepare('SELECT v FROM t ORDER BY rowid').all() as { v: unknown }[]).map((r) => r.v);

function plain(file: string, rows: string[]): void {
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE t(v TEXT); CREATE INDEX t_v ON t(v)');
  const insert = db.prepare('INSERT INTO t VALUES (?)');
  for (const v of rows) insert.run(v);
  db.close();
}

/** A database kept open in WAL mode that never checkpoints, as a browser keeps one. */
function walDatabase(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t(v TEXT)');
  return db;
}

const isReason = (reason: string) => (e: unknown): boolean => e instanceof SnapshotError && e.reason === reason;

test('a database another connection holds in exclusive mode is read, and nothing is written beside it', async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'data.sqlite');
  plain(file, ['one']);
  const owner = new DatabaseSync(file);
  try {
    owner.exec("PRAGMA locking_mode = EXCLUSIVE; INSERT INTO t VALUES ('two')");
    const before = readdirSync(dir).sort();
    const bytes = readFileSync(file);
    assert.deepEqual(await withSnapshot(file, { maxBytes: MAX }, values), ['one', 'two']);
    assert.deepEqual(readdirSync(dir).sort(), before);
    assert.deepEqual(readFileSync(file), bytes);
  } finally {
    owner.close();
  }
});

test('a WAL database is its file with the committed transactions of the WAL laid over it', async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'data.sqlite');
  const owner = walDatabase(file);
  try {
    owner.exec("INSERT INTO t VALUES ('one'); INSERT INTO t VALUES ('two'); UPDATE t SET v = 'ONE' WHERE v = 'one'");
    assert.ok(statSync(`${file}-wal`).size > 32, 'the changes are in the WAL only');
    assert.deepEqual(await withSnapshot(file, { maxBytes: MAX }, values), ['ONE', 'two']);
  } finally {
    owner.close();
  }
});

test('the pages of a transaction still open are left out, even when SQLite spilled them into the WAL', async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'data.sqlite');
  const owner = walDatabase(file);
  try {
    owner.exec("INSERT INTO t VALUES ('kept')");
    const committed = statSync(`${file}-wal`).size;
    owner.exec('PRAGMA cache_size = 2; BEGIN');
    const insert = owner.prepare('INSERT INTO t VALUES (?)');
    for (let i = 0; i < 3000; i++) insert.run(`uncommitted-${i}-${'x'.repeat(200)}`);
    assert.ok(statSync(`${file}-wal`).size > committed, 'the open transaction spilled pages into the WAL');
    assert.deepEqual(await withSnapshot(file, { maxBytes: MAX }, values), ['kept']);
    owner.exec('ROLLBACK');
  } finally {
    owner.close();
  }
});

test('a WAL frame whose checksum fails ends the WAL there: its transaction is left out', async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'data.sqlite');
  const owner = walDatabase(file);
  try {
    owner.exec("INSERT INTO t VALUES ('one')");
    owner.exec("INSERT INTO t VALUES ('two')");
    const wal = `${file}-wal`;
    const fd = openSync(wal, 'r+');
    try {
      // A byte of the page in the last frame: the commit of the second insert.
      const at = statSync(wal).size - 100;
      const b = Buffer.alloc(1);
      readSync(fd, b, 0, 1, at);
      b[0] = (b[0] ?? 0) ^ 0xff;
      writeSync(fd, b, 0, 1, at);
    } finally {
      closeSync(fd);
    }
    assert.deepEqual(await withSnapshot(file, { maxBytes: MAX }, values), ['one']);
  } finally {
    owner.close();
  }
});

test('a journal with a transaction is a write under way: read again, then given up as changing', async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'data.sqlite');
  plain(file, ['one']);
  // No transaction: an empty journal, or one whose header is zeroed, as SQLite leaves them.
  writeFileSync(`${file}-journal`, '');
  assert.deepEqual(await withSnapshot(file, { maxBytes: MAX }, values), ['one']);
  writeFileSync(`${file}-journal`, Buffer.alloc(512));
  assert.deepEqual(await withSnapshot(file, { maxBytes: MAX }, values), ['one']);
  writeFileSync(`${file}-journal`, Buffer.concat([Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]), Buffer.alloc(504)]));
  let reads = 0;
  await assert.rejects(withSnapshot(file, { maxBytes: MAX, attempts: 2, afterRead: () => reads++ }, values), isReason('changing'));
  assert.equal(reads, 0, 'nothing is read while the journal holds a transaction');
});

test('a database written while it is read is read again', async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'data.sqlite');
  plain(file, ['one']);
  let reads = 0;
  const got = await withSnapshot(file, { maxBytes: MAX, afterRead: () => {
    if (reads++ === 0) {
      const writer = new DatabaseSync(file);
      writer.exec("INSERT INTO t VALUES ('two')");
      writer.close();
    }
  } }, values);
  assert.equal(reads, 2);
  assert.deepEqual(got, ['one', 'two']);
});

test('a database read only: no change reaches it, in memory or on disk', async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'data.sqlite');
  plain(file, ['one']);
  const bytes = readFileSync(file);
  await assert.rejects(withSnapshot(file, { maxBytes: MAX }, (db) => db.exec("INSERT INTO t VALUES ('two')")), /readonly/);
  await assert.rejects(withSnapshot(file, { maxBytes: MAX }, (db) => db.exec('DROP TABLE t')), /readonly/);
  assert.deepEqual(readFileSync(file), bytes);
  assert.deepEqual(readdirSync(dir), ['data.sqlite']);
});

test('only tables and indexes: a view, a trigger or a file of another kind is refused', async (t) => {
  const dir = tempDir(t);
  const view = join(dir, 'view.sqlite');
  plain(view, []);
  const v = new DatabaseSync(view);
  v.exec('CREATE VIEW w AS SELECT v FROM t');
  v.close();
  await assert.rejects(withSnapshot(view, { maxBytes: MAX }, values), isReason('layout'));

  const trigger = join(dir, 'trigger.sqlite');
  plain(trigger, []);
  const g = new DatabaseSync(trigger);
  g.exec('CREATE TABLE log(x); CREATE TRIGGER t_ins AFTER INSERT ON t BEGIN INSERT INTO log VALUES (1); END');
  g.close();
  await assert.rejects(withSnapshot(trigger, { maxBytes: MAX }, values), isReason('layout'));

  const text = join(dir, 'notes.txt');
  writeFileSync(text, 'plain text, not a database'.repeat(10));
  await assert.rejects(withSnapshot(text, { maxBytes: MAX }, values), isReason('not-sqlite'));

  // An empty file is an empty database.
  const empty = join(dir, 'empty.sqlite');
  writeFileSync(empty, '');
  assert.equal(await withSnapshot(empty, { maxBytes: MAX }, (db) => (db.prepare('SELECT count(*) AS n FROM sqlite_master').get() as { n: number }).n), 0);
});

test('a damaged database is read once more, then its error stands; one too large is never read', async (t) => {
  const dir = tempDir(t);
  const damaged = join(dir, 'damaged.sqlite');
  writeFileSync(damaged, Buffer.concat([Buffer.from('SQLite format 3\0', 'latin1'), Buffer.alloc(4080, 1)]));
  let reads = 0;
  await assert.rejects(withSnapshot(damaged, { maxBytes: MAX, afterRead: () => reads++ }, values),
    (e: Error & { code?: string }) => e.code === 'ERR_SQLITE_ERROR');
  assert.equal(reads, 2);

  const file = join(dir, 'data.sqlite');
  plain(file, ['one']);
  await assert.rejects(withSnapshot(file, { maxBytes: 1024 }, values), isReason('too-large'));
});

test('a link is never followed and a pipe never waited on: the database and its journal are files', { skip: process.platform === 'win32' }, async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'data.sqlite');
  plain(file, ['one']);
  symlinkSync(file, join(dir, 'link.sqlite'));
  await assert.rejects(withSnapshot(join(dir, 'link.sqlite'), { maxBytes: MAX }, values), (e: Error & { code?: string }) => e.code === 'ELOOP');
  // A pipe in the journal's place: opening it for reading would wait for a writer that never comes.
  execFileSync('mkfifo', [`${file}-journal`]);
  await assert.rejects(withSnapshot(file, { maxBytes: MAX }, values), isReason('not-a-file'));
  rmSync(`${file}-journal`);
  mkdirSync(`${file}-wal`);
  await assert.rejects(withSnapshot(file, { maxBytes: MAX }, values), isReason('not-a-file'));
});
