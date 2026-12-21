import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareDevRuntime } from '../desktop/scripts/dev-runtime.mjs';
import { launchDevRuntime } from '../desktop/scripts/dev-launch.mjs';

const desktop = fileURLToPath(new URL('../desktop/', import.meta.url));
const electron = createRequire(join(desktop, 'package.json'))('electron');
const runtime = prepareDevRuntime(electron, join(desktop, '.dev', 'runtime'));
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
delete env.NODE_OPTIONS;
launchDevRuntime(runtime, [join(desktop, 'dist/workspace/main.cjs')], env);
