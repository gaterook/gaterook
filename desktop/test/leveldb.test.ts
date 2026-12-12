import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { crc32c, LevelDbError, logRecords, maskCrc, readLevelDb, snappyUncompress, unmaskCrc } from '../src/main/leveldb.ts';
import { batch, logFile, snappyCompress, writeDatabase } from './leveldb-fixture.ts';

function tempDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'gw-leveldb-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const text = (m: Map<string, Buffer | null>): Record<string, string | null> =>
  Object.fromEntries([...m].map(([k, v]) => [k, v === null ? null : v.toString('latin1')]));

test('CRC32C and LevelDB\'s mask', () => {
  assert.equal(crc32c(Buffer.from('123456789')), 0xe3069283);
  assert.equal(crc32c(Buffer.alloc(32)), 0x8a9136aa);
  for (const n of [0, 1, 0xe3069283, 0xffffffff, 0x12345678]) assert.equal(unmaskCrc(maskCrc(n)), n);
  assert.notEqual(maskCrc(0x12345678), 0x12345678);
});

test('Snappy: literals and copies of every form come back byte for byte', () => {
  const random = randomBytes(70_000);
  const inputs = [
    Buffer.alloc(0),
    Buffer.from('short'),
    Buffer.from('abcdabcdabcdabcd'.repeat(40)),
    Buffer.alloc(5000, 0x61),
    Buffer.concat([randomBytes(3000), Buffer.from('a block repeated three thousand bytes later'), randomBytes(100)]),
    Buffer.concat([random, random]),
    randomBytes(300),
    randomBytes(66_000),
  ];
  for (const input of inputs) assert.deepEqual(snappyUncompress(snappyCompress(input)), input);
  // The copy with an offset past 64 KiB uses the four-byte form.
  const far = snappyCompress(Buffer.concat([random, random]));
  assert.ok(far.length < 80_000);
});

test('Snappy: a damaged stream is an error, never a guess', () => {
  const bad = [
    Buffer.from([4, 0x01, 0x01]), // a copy before anything was written
    Buffer.from([10, 9 << 2, 0x41, 0x42]), // a literal longer than what follows
    Buffer.from([5, 0 << 2, 0x41]), // shorter than its declared length
    Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x01]), // a length that never ends
  ];
  for (const b of bad) assert.throws(() => snappyUncompress(b), LevelDbError);
  assert.throws(() => snappyUncompress(snappyCompress(Buffer.alloc(100)), 50), /larger than GateRook reads/);
});

test('log records: fragments join across blocks; a damaged block is skipped with the rest of it', () => {
  const records = [Buffer.alloc(10, 1), randomBytes(40_000), randomBytes(100_000), Buffer.alloc(5, 2)];
  assert.deepEqual([...logRecords(logFile(records))], records);

  // Two records in the first block, one in the second: damage the first and its block is lost, the next one isn't.
  const file = logFile([Buffer.alloc(100, 3), Buffer.alloc(100, 4), Buffer.alloc(40_000, 5)]);
  const damaged = Buffer.from(file);
  damaged[20] = damaged[20]! ^ 0xff;
  const got = [...logRecords(damaged)];
  assert.equal(got.length, 0, 'the third record starts in the first block, so it goes too');
  // Six bytes left at the end of the block are padding, so the last record lies wholly in the second block. (With
  // seven left, LevelDB writes an empty first fragment there, and the record would start in the damaged block.)
  const later = logFile([Buffer.alloc(100, 3), Buffer.alloc(32_768 - 107 - 7 - 6, 6), Buffer.alloc(50, 7)]);
  const hurt = Buffer.from(later);
  hurt[20] = hurt[20]! ^ 0xff;
  assert.deepEqual([...logRecords(hurt)], [Buffer.alloc(50, 7)]);

  // A record cut off at the end (a write in progress) is left out; the ones before it stay.
  const whole = logFile([Buffer.alloc(30, 8), Buffer.alloc(30, 9)]);
  assert.deepEqual([...logRecords(whole.subarray(0, whole.length - 5))], [Buffer.alloc(30, 8)]);
});

test('a database: the newest entry of each key wins across tables and logs; deletions hide older values', (t) => {
  const dir = tempDir(t);
  const many = Array.from({ length: 100 }, (_, i) => ({ key: `m${String(i).padStart(3, '0')}`, sequence: 100 + i, value: `value ${i} `.repeat(20) }));
  writeDatabase(dir, {
    tables: [
      { file: 5, entries: [
        { key: 'a', sequence: 1, value: 'a1' }, { key: 'b', sequence: 2, value: 'b1' }, { key: 'c', sequence: 3, value: 'c1' },
        { key: 'd', sequence: 5, value: null }, { key: 'd', sequence: 4, value: 'd1' }, ...many,
      ] },
      { file: 7, entries: [{ key: 'a', sequence: 10, value: 'a2' }, { key: 'e', sequence: 11, value: 'e1' }, { key: 'g', sequence: 30, value: 'table' }],
        ext: 'sst', compress: false },
      { file: 8, entries: [{ key: 'z', sequence: 12, value: 'from a table the manifest deleted' }] },
    ],
    logs: [
      { file: 2, batches: [batch(60, [['p', 'previous log']])] },
      { file: 3, batches: [batch(50, [['old', 'an old log']])] },
      { file: 9, batches: [batch(20, [['b', 'b2'], ['c', null], ['f', 'f1'], ['g', 'log']]), batch(24, [['b', 'b3']])] },
    ],
    logNumber: 9,
    prevLogNumber: 2,
    edits: [{ deleted: [[0, 8]] }],
  });
  const all = readLevelDb(dir, { want: () => 'value' });
  const plain = text(all);
  assert.deepEqual(Object.fromEntries(Object.entries(plain).filter(([k]) => !k.startsWith('m'))),
    { a: 'a2', b: 'b3', e: 'e1', f: 'f1', g: 'table', p: 'previous log' });
  assert.equal(Object.keys(plain).filter((k) => k.startsWith('m')).length, 100);
  assert.equal(plain['m042'], 'value 42 '.repeat(20));
  assert.equal(readFileSync(join(dir, '000005.ldb')).includes(Buffer.from('value 42 '.repeat(20))), false, 'its blocks are compressed');

  const some = readLevelDb(dir, { want: (k) => (k.toString() === 'a' ? 'value' : k.toString() === 'b' ? 'presence' : false) });
  assert.deepEqual(text(some), { a: 'a2', b: null });
});

test('a database that doesn\'t parse is an error that names no value', (t) => {
  const none = tempDir(t);
  assert.throws(() => readLevelDb(none, { want: () => 'value' }), /no CURRENT file/);

  const odd = tempDir(t);
  writeFileSync(join(odd, 'CURRENT'), '../../etc/passwd\n');
  assert.throws(() => readLevelDb(odd, { want: () => 'value' }), LevelDbError);

  const damaged = tempDir(t);
  writeDatabase(damaged, { tables: [{ file: 5, entries: [{ key: 'secret', sequence: 1, value: 'do-not-print' }], compress: false }], logNumber: 6 });
  const table = join(damaged, '000005.ldb');
  const bytes = readFileSync(table);
  bytes[bytes.indexOf('do-not-print')] = bytes[bytes.indexOf('do-not-print')]! ^ 0x01;
  writeFileSync(table, bytes);
  assert.throws(() => readLevelDb(damaged, { want: () => 'value' }), (e: Error) =>
    e instanceof LevelDbError && /damaged/.test(e.message) && !e.message.includes('do-not-print'));

  // A table the manifest names has gone (a compaction in between): the read starts again, then gives up.
  const moving = tempDir(t);
  writeDatabase(moving, { tables: [{ file: 5, entries: [{ key: 'k', sequence: 1, value: 'v' }] }], logNumber: 6 });
  unlinkSync(join(moving, '000005.ldb'));
  assert.throws(() => readLevelDb(moving, { want: () => 'value' }), /kept changing/);
});
