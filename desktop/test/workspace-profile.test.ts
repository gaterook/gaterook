import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { selectProfile } from '../src/workspace/profile.ts';
import { rendererMethods } from '../src/workspace/renderer-methods.ts';

test('renderer can inspect GRAI but cannot enroll a workspace client', () => {
  const methods = new Set<string>(rendererMethods);
  assert(methods.has('services.status'));
  assert(methods.has('services.refresh'));
  assert(!methods.has('services.connect'));
  assert(!methods.has('private.services.start'));
  assert(!methods.has('private.services.console'));
  assert(!methods.has('services.open'));
});

test('workspace uses a stable development Keychain identity and a separate profile across launches', () => {
  const root = resolve('example', 'desktop');
  const home = resolve('example', 'user');
  const run = (isPackaged: boolean, devHome?: string) => {
    const names: string[] = [];
    const path = selectProfile(
      { isPackaged, setName: name => names.push(name) },
      resolve(root, 'dist', 'workspace'),
      home,
      devHome,
    );
    return { names, path };
  };
  const dev = run(false);
  assert.deepEqual(dev, { names: ['GateRook Workspace Dev'], path: resolve(root, '.dev', 'workspace-dev') });
  assert.deepEqual(run(true), { names: ['GateRook'], path: resolve(home, '.gaterook') });
  assert.deepEqual(run(false), dev);
  // A second development copy has a profile of its own under the same identity. An installed application takes none.
  const second = resolve(root, '.dev', 'workspace-dev-2');
  assert.deepEqual(run(false, second), { ...dev, path: second });
  assert.deepEqual(run(true, second), run(true));
});
