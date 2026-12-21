// Build local transition binaries from two reviewed checkouts. The outer
// package must preserve the signed bytes, including the CLI and both pinned helpers.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    'grai-packages': { type: 'string' },
    'grai-checkout': { type: 'string' },
    'retire-at': { type: 'string' },
    'sign-identity': { type: 'string' },
  },
});
const retirement = values['retire-at'];
if (process.platform !== 'darwin' || !values['grai-checkout'] ||
    !/^[1-9][0-9]{9}$/.test(retirement ?? '') || Number(retirement) * 1000 < Date.now() + 300000) {
  throw new Error('Use macOS with --grai-checkout PATH and --retire-at FUTURE_UNIX_SECONDS.');
}
const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const backend = join(root, 'backend');
const grai = realpathSync(values['grai-checkout']);
const identity = values['sign-identity'] ?? '-';
const output = join(root, 'desktop/dist/workspace');
const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex');
if (!identity || !existsSync(join(output, 'main.cjs')) || realpathSync(output) !== output ||
    !/^module github\.com\/gaterook\/grai$/m.test(readFileSync(join(grai, 'go.mod'), 'utf8'))) {
  throw new Error('Build the workspace first and supply a reviewed GRAI checkout.');
}
for (const name of ['batch.go', 'channel.go', 'controller_darwin.go']) {
  const file = dir => join(dir, 'internal/upgrade', name);
  if (digest(file(backend)) !== digest(file(grai))) throw new Error('Incompatible transition protocol.');
}
const stage = mkdtempSync(join(output, '.transition-'));
const helper = join(stage, 'transition');
const migration = 'github.com/gaterook/gaterook/backend/internal/migration';
function build(dir, target, name, id, args = []) {
  const path = join(target, name);
  execFileSync('go', ['build', '-mod=readonly', '-trimpath', ...args, '-o', path, './cmd/' + name], {
    cwd: dir, stdio: 'inherit', env: { ...process.env, CGO_ENABLED: '1', GOWORK: 'off', GOFLAGS: '' },
  });
  execFileSync('/usr/bin/codesign', ['--force', '--sign', identity, '--identifier', id, '--options', 'runtime', path]);
  const verify = ['--verify', '--strict'];
  if (identity !== '-') {
    verify.push('-R=anchor apple generic and identifier "' + id + '" and certificate leaf[subject.OU] = "3TQQT549QW" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and not entitlement["com.apple.security.get-task-allow"] exists');
  }
  execFileSync('/usr/bin/codesign', [...verify, path]);
  return digest(path);
}
try {
  mkdirSync(helper, { mode: 0o700 });
  // Use only the per-architecture release index embedded in the supported
  // GRAI binary. Never accept an arbitrary Go overlay from the caller.
  const pins = {
    arm64: '989d794137affe2afa9eb7347485fa00b3512175998b4759458080a37de32b3f',
    x64: 'e1c858a77b441125df3d14609e314abf74a26b3b20628c29562a8a3b02d6a947',
  };
  const data = readFileSync(join(values['grai-packages'] ?? join(grai, 'dist/packages'), '_release.go'));
  if (createHash('sha256').update(data).digest('hex') !== pins[process.arch]) {
    throw new Error('Use the reviewed GRAI 0.7.1 package index for this Mac.');
  }
  const index = join(stage, '_release.go');
  const overlay = join(stage, 'overlay.json');
  writeFileSync(index, data, { flag: 'wx' });
  writeFileSync(overlay, JSON.stringify({ Replace: { [join(grai, 'internal/packages/release.go')]: index } }), { flag: 'wx' });
  const cli = build(grai, helper, 'grai', 'com.gaterook.grai', ['-overlay', overlay]);
  const binary = join(helper, 'grai');
  const version = JSON.parse(execFileSync(binary, ['version', '--json'], {
    cwd: stage, env: { HOME: stage, PATH: '/usr/bin:/bin' }, encoding: 'utf8',
  }));
  if (version.gateRookImport !== 'gate-v132-v1' || version.version !== '0.7.1' || version.extraUpdateKeys || version.protocolVersion !== 1) {
    throw new Error('Incompatible GRAI command line application.');
  }
  const exporter = build(backend, helper, 'gaterook-export', 'com.gaterook.workspace.export', ['-tags', 'legacyexport']);
  const importer = build(grai, helper, 'grai-import', 'com.gaterook.grai');
  const flags = ['ExporterDigest=' + exporter, 'ImporterDigest=' + importer, 'RetirementUnix=' + retirement];
  const config = flags.map(field => '-X ' + migration + '.' + field);
  const client = 'github.com/gaterook/gaterook/backend/internal/grai';
  config.push('-X ' + client + '.BundledDigest=' + cli, '-X ' + client + '.BundledSize=' + lstatSync(binary).size);
  const core = build(backend, stage, 'gaterook-core', 'com.gaterook.workspace.core', ['-ldflags', config.join(' ')]);
  writeFileSync(join(stage, 'core.sha256'), core, { flag: 'wx' });
  const dest = join(output, 'transition');
  if (existsSync(dest)) {
    if (!lstatSync(dest).isDirectory()) throw new Error('Unexpected transition output.');
    renameSync(dest, join(stage, 'previous'));
  }
  renameSync(helper, dest);
  for (const file of ['gaterook-core', 'core.sha256']) renameSync(join(stage, file), join(output, file));
  console.log(identity === '-' ? 'Local package only. Live migration requires Developer ID.' : 'Verified signed transition helpers.');
} finally {
  rmSync(stage, { recursive: true, force: true });
}
