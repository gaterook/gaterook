import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const root = new URL('../', import.meta.url);

/** The usual run. The last three parts do not depend on each other. */
const usual = [
  [['scripts', 'node --test "scripts/*.test.mjs"']],
  [['core', 'npm run test:v3'], ['desktop', 'npm test -w desktop'], ['ui', 'npm test -w ui']],
];

/** Slow checks of one area. Run them after a change there. */
const areas = {
  git: [[['git', 'cd backend && go test ./internal/git ./internal/workspace', { GATEROOK_TEST_GIT: '1' }]]],
  native: [[['native',
    'cd desktop && node --disable-warning=ExperimentalWarning --test test/computer-use-native.test.mjs test/run-window-caller.test.mjs',
    { GATEROOK_TEST_NATIVE: '1' }]]],
};

/** Runs each group at the same time, and the next one only after the previous one passed. */
export async function runTests(groups, write = text => process.stdout.write(text)) {
  for (const group of groups) {
    const results = await Promise.all(group.map(part => run(part, write)));
    if (results.includes(false)) return false;
  }
  return true;
}

function run([name, command, env], write) {
  const started = Date.now();
  return new Promise(resolve => {
    const output = [];
    const child = spawn(command, { cwd: root, shell: true, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', data => output.push(data));
    child.stderr.on('data', data => output.push(data));
    child.on('error', error => output.push(Buffer.from(error.message + '\n')));
    child.on('close', code => {
      const passed = code === 0;
      if (!passed) write(Buffer.concat(output).toString());
      write(`${passed ? 'passed' : 'FAILED'}  ${name}  ${((Date.now() - started) / 1000).toFixed(1)} s\n`);
      resolve(passed);
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const area = process.argv[2];
  if (area && !Object.hasOwn(areas, area)) {
    console.error(`Unknown tests: ${area}. Choose ${Object.keys(areas).join(' or ')}, or name none for the usual run.`);
    process.exitCode = 2;
  } else if (!await runTests(area ? areas[area] : usual)) {
    process.exitCode = 1;
  }
}
