import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { devFolder, prepareDevHome } from '../desktop/scripts/dev-home.mjs';
import { prepareDevRuntime } from '../desktop/scripts/dev-runtime.mjs';
import { launchDevRuntime } from '../desktop/scripts/dev-launch.mjs';

// The copy for tests, with a build of its own: npm start -- --test
// A second copy of the usual build beside the first one: npm start -- --home desktop/.dev/workspace-dev-2
let home, test, main;
try {
  ({ home, test } = parseArgs({ options: { home: { type: 'string' }, test: { type: 'boolean' } } }).values);
  if (home !== undefined) home = prepareDevHome(home);
  main = join(devFolder(test), 'dist/workspace/main.cjs');
  if (!existsSync(main)) throw new Error(`Build it first: npm run build${test ? ' -- --test' : ''}`);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
const electron = createRequire(new URL('../desktop/package.json', import.meta.url))('electron');
const runtime = prepareDevRuntime(electron, join(devFolder(test), '.dev', 'runtime'));
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
delete env.NODE_OPTIONS;
delete env.GW_DEV_HOME;
delete env.GW_DEV_TEST;
if (home) env.GW_DEV_HOME = home;
if (test) env.GW_DEV_TEST = '1';
launchDevRuntime(runtime, [main], env);
