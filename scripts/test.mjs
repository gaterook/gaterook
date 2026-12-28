import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

const root = new URL('../', import.meta.url);
const folder = name => fileURLToPath(new URL(name, root));
const node = process.execPath;

/** Everything at once: after an upgrade of Go, Node.js, Angular or Electron. */
const all = [
  [['scripts', ['node --test "scripts/*.test.mjs"']]],
  [
    ['core', ['npm run test:v3'], { env: { GATEROOK_TEST_GIT: '1' } }],
    ['desktop', ['npm test -w desktop'], { env: { GATEROOK_TEST_CORE: '1', GATEROOK_TEST_NATIVE: '1' } }],
    ['ui', ['npm test -w ui']],
  ],
];

/** Slow checks of one area. Run them after a change there. */
const areas = {
  all: () => all,
  git: () => [[['git', ['cd backend && go test ./internal/git ./internal/workspace ./internal/agents'], { env: { GATEROOK_TEST_GIT: '1' } }]]],
  native: () => [[['native',
    ['cd desktop && node --disable-warning=ExperimentalWarning --test test/computer-native.test.mjs test/computer-caller.test.mjs'],
    { env: { GATEROOK_TEST_NATIVE: '1' } }]]],
};

/** A command in GateRook already has a macOS sandbox. Probe independently of the policies under test.
 * Go records the mode as a test input, so a terminal run cannot reuse a nested result. */
export function sandboxMode(platform = process.platform, run = spawnSync) {
  if (platform !== 'darwin') return 'native';
  const probe = run('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'],
    { encoding: 'utf8', timeout: 3000 });
  if (probe.error) throw probe.error;
  if (probe.status === 0) return 'native';
  if (probe.status === 71 && probe.stdout === '' &&
      probe.stderr === 'sandbox-exec: sandbox_apply: Operation not permitted\n') return 'nested';
  throw new Error(`The macOS sandbox probe failed (${probe.signal ?? probe.status}): ${probe.stderr}`);
}

/** The usual run: only the tests of essential-tests.json. The code of the others has to compile. */
function essential() {
  const { core, desktop, ui, scripts } = JSON.parse(readFileSync(new URL('essential-tests.json', import.meta.url), 'utf8'));
  const sandbox = sandboxMode();
  if (sandbox === 'nested') {
    console.warn('Limited macOS coverage: sandbox_apply refused nesting. The three isolation tests check policy and refusal. ' +
      'Run npm test in a regular terminal to exercise the programs inside their own sandboxes.');
  }
  const names = files => Object.values(files).flat();
  const pattern = files => names(files).map(name => name.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')).join('|');
  const ng = createRequire(new URL('ui/package.json', root)).resolve('@angular/cli/bin/ng.js');
  return [[
    ['core', [
      'go vet ./...',
      ['go', 'test', '-v', '-run', `^(${pattern(core)})$`, ...Object.keys(core).map(path => `./${path}`)],
    ], { cwd: folder('backend'), env: { GATEROOK_TEST_GIT: '1', GATEROOK_TEST_SANDBOX: sandbox }, names: names(core) }],
    ['desktop', [
      'npm run typecheck',
      [node, '--disable-warning=ExperimentalWarning', '--test', '--test-reporter=spec',
        `--test-name-pattern=${pattern(desktop)}`, ...Object.keys(desktop)],
    ], { cwd: folder('desktop'), env: { GATEROOK_TEST_CORE: '1' }, names: names(desktop) }],
    ['ui', [
      'npm run sync-assets',
      [node, ng, 'test', '--watch=false', '--reporters=verbose', `--filter=${pattern(ui)}`,
        ...Object.keys(ui).map(path => `--include=${path}`)],
      // One process: loading the application costs far more than these tests, and each process loads it again.
    ], { cwd: folder('ui'), env: { VITEST_MAX_WORKERS: '1' }, names: names(ui) }],
    ['scripts', [[node, '--test', '--test-reporter=spec', `--test-name-pattern=${pattern(scripts)}`, ...Object.keys(scripts)]],
      { names: names(scripts) }],
    ['ui types', ['npx tsc -p tsconfig.spec.json --noEmit'], { cwd: folder('ui') }],
  ]];
}

/** Runs each group at the same time, and the next one only after the previous one passed. */
export async function runTests(groups, write = text => process.stdout.write(text)) {
  for (const group of groups) {
    const results = await Promise.all(group.map(part => run(part, write)));
    if (results.includes(false)) return false;
  }
  return true;
}

/** Runs the steps of a part in turn. A part with names fails when one of these tests did not pass. */
async function run([name, steps, { cwd = folder('.'), env, names = [] } = {}], write) {
  const started = Date.now();
  let output = '';
  let passed = true;
  for (const step of steps) {
    const result = await start(step, { cwd, env: { ...process.env, ...env } });
    output += result.output;
    passed = result.passed;
    if (!passed) break;
  }
  if (passed && names.length) {
    const lines = stripVTControlCharacters(output).split('\n').filter(line => /^\s*(--- PASS:|✔|✓)/.test(line));
    const missing = names.filter(test => !lines.some(line => line.includes(test)));
    if (missing.length) {
      passed = false;
      output = `These tests of scripts/essential-tests.json did not run:\n${missing.map(test => `  ${test}\n`).join('')}`;
    }
  }
  if (!passed) write(output);
  const count = names.length ? `  ${names.length} tests` : '';
  write(`${passed ? 'passed' : 'FAILED'}  ${name}${count}  ${((Date.now() - started) / 1000).toFixed(1)} s\n`);
  return passed;
}

/** A text runs in a shell. A list starts its program directly, so that nothing has to be quoted. */
function start(step, options) {
  return new Promise(resolve => {
    const output = [];
    const stdio = ['ignore', 'pipe', 'pipe'];
    const child = typeof step === 'string'
      ? spawn(step, { ...options, shell: true, stdio })
      : spawn(step[0], step.slice(1), { ...options, stdio });
    child.stdout.on('data', data => output.push(data));
    child.stderr.on('data', data => output.push(data));
    child.on('error', error => output.push(Buffer.from(error.message + '\n')));
    child.on('close', code => resolve({ passed: code === 0, output: Buffer.concat(output).toString() }));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const area = process.argv[2];
  if (area && !Object.hasOwn(areas, area)) {
    console.error(`Unknown tests: ${area}. Choose ${Object.keys(areas).join(', ')}, or name none for the usual run.`);
    process.exitCode = 2;
  } else if (!await runTests(area ? areas[area]() : essential())) {
    process.exitCode = 1;
  }
}
