import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { prepareDevHome } from '../desktop/scripts/dev-home.mjs';
import { prepareDevRuntime } from '../desktop/scripts/dev-runtime.mjs';
import { launchDevRuntime } from '../desktop/scripts/dev-launch.mjs';

// A second copy beside the first one: npm start -- --home desktop/.dev/workspace-dev-2
let home;
try {
  ({ home } = parseArgs({ options: { home: { type: 'string' } } }).values);
  if (home !== undefined) home = prepareDevHome(home);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
const desktop = fileURLToPath(new URL('../desktop/', import.meta.url));
const electron = createRequire(join(desktop, 'package.json'))('electron');
const runtime = prepareDevRuntime(electron, join(desktop, '.dev', 'runtime'));
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
delete env.NODE_OPTIONS;
delete env.GW_DEV_HOME;
if (home) env.GW_DEV_HOME = home;
launchDevRuntime(runtime, [join(desktop, 'dist/workspace/main.cjs')], env);
