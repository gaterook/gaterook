import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { endWith, openBehind, secondCopy, startedByHost } from '../src/workspace/second-copy.ts';

test('a second copy learns from its start who uses it, and keeps its data beside those of its host', () => {
  const { arguments: args, environment } = secondCopy('/build/main.cjs', '/homes/dev');
  assert.deepEqual(args, ['/build/main.cjs']);
  assert.equal(environment['GW_DEV_HOME'], '/homes/dev-2');
  // The helper adds the window that lies furthest back.
  const env: NodeJS.ProcessEnv = { ...environment, GW_DEV_ABOVE: '42', PATH: '/bin' };
  assert.deepEqual(startedByHost(env), { host: process.pid, above: '42' });
  assert.deepEqual(env, { GW_DEV_HOME: '/homes/dev-2', PATH: '/bin' });
  // A copy that the person has started belongs to nobody.
  for (const host of [undefined, '', '0', '1', '-5', 'all']) assert.equal(startedByHost({ GW_DEV_HOST: host }), undefined, host);
});

test('a second copy ends once its host is gone', async () => {
  const host = spawn('/bin/sleep', ['30']);
  let quits = 0;
  endWith(host.pid!, () => quits++, 20);
  await delay(100);
  assert.equal(quits, 0);
  host.kill('SIGKILL');
  await once(host, 'exit');
  await delay(100);
  assert.equal(quits, 1);
});

test('a second copy opens behind the windows of the person', () => {
  const area = { x: 0, y: 33, width: 1728, height: 1012 };
  const open = (gone: boolean) => {
    const did: unknown[] = [];
    openBehind(
      {
        setBounds: (bounds) => void did.push(bounds),
        moveAbove: (window) => {
          if (gone) throw new Error('Invalid media source id');
          did.push(window);
        },
        showInactive: () => void did.push('shown'),
      },
      area,
      '42',
    );
    return did;
  };
  assert.deepEqual(open(false), [area, 'window:42:0']);
  // That window can close at the same moment.
  assert.deepEqual(open(true), [area, 'shown']);
});
