import { execFileSync, spawn } from 'node:child_process';
import { closeSync, createReadStream, mkdtempSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export function launchDevRuntime(runtime, args, env) {
  if (process.platform === 'darwin') return launchMac(runtime, args, env);
  const child = spawn(runtime, args, { env, stdio: 'inherit' });
  const stop = () => child.kill('SIGTERM');
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}

// A direct spawn attributes Screen Recording and Accessibility to the terminal or IDE.
// Ask Launch Services to start the same signed bundle that the permission panel offers for dragging.
function launchMac(runtime, args, env) {
  const bundle = dirname(dirname(dirname(runtime)));
  const dir = mkdtempSync(join(tmpdir(), 'gw-dev-'));
  const [input, output, errors] = ['stdin', 'stdout', 'stderr'].map(name => join(dir, name));
  const handles = [];
  const cleanup = () => {
    for (const fd of handles) closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    // open takes paths, not inherited descriptors. Hold both ends until launch so a failed start
    // cannot leave a reader blocked. No console data is written to disk.
    execFileSync('/usr/bin/mkfifo', ['-m', '600', input, output, errors]);
    for (const path of [input, output, errors]) handles.push(openSync(path, 'r+'));
    for (const [path, stream] of [[output, process.stdout], [errors, process.stderr]]) {
      createReadStream(path, { fd: openSync(path, 'r') }).pipe(stream, { end: false });
    }
    const child = spawn('/usr/bin/open', ['-n', '-W', '-a', bundle,
      '--stdin', input, '--stdout', output, '--stderr', errors, '--args', ...args], {
      detached: true, stdio: 'inherit', env: { ...env, GW_DEV_LAUNCH_CWD: process.cwd(), GW_DEV_LAUNCH_DIR: dir },
    });
    // Stop only this instance, even when several homes share the same cached app.
    const stop = () => writeSync(handles[0], 'quit\n');
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    child.once('error', error => console.error(error.message));
    child.once('close', code => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      // open -W reports launch success even if Electron refused to start or crashed.
      try {
        const result = readFileSync(join(dir, 'exit-code'), 'utf8');
        process.exitCode = code || (/^\d{1,3}$/.test(result) && Number(result) <= 255 ? Number(result) : 1);
      } catch {
        process.exitCode = code || 1;
      } finally {
        cleanup();
      }
    });
  } catch (error) {
    cleanup();
    throw error;
  }
}
