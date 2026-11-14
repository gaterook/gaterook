// The temporary core that validates a full backup before anything local is replaced (ARCHITECTURE.md §4.1): an empty
// home of its own under the live home's `tmp`, ports of its own, stopped and removed when the restore ends. It never
// goes through the unlock gate and never touches the live home's key files: it gets a copy of the file key this
// session already unlocked, or none. Electron-free, so the unit tests drive it with a fake core.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { CoreSupervisor, type CoreLaunchSpec, type ReadyCore } from './core-supervisor.ts';
import type { FileKeyPlan } from './file-key.ts';
import type { RestoreContext } from './full-backup.ts';
import { privateDirectory } from './full-backup-files.ts';
import { findFreePort } from './ports.ts';

/**
 * The part of a full restore that a quit request ends: everything before the person is asked to confirm the
 * replacement. Until then nothing local was replaced, so quitting stops the validation, a validator that hangs
 * included, and the app quits once the restore has cleaned up. From the confirmation on the restore finishes first,
 * as a backup that is being written does.
 */
export class RestoreValidation {
  private readonly controller = new AbortController();
  private confirmed = false;

  /** Aborted by a quit request that came in time; its reason is the error the restore fails with. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** A quit request: it ends the validation until the person is asked to confirm, and changes nothing afterwards. */
  quit(): void {
    if (!this.confirmed && !this.controller.signal.aborted) this.controller.abort(new Error('GateRook is closing.'));
  }

  /** The backup is valid and the person is asked next. Throws when a quit request already ended the restore. */
  confirming(): void {
    this.controller.signal.throwIfAborted();
    this.confirmed = true;
  }
}

export interface RestoreValidatorOptions {
  /** The live home. The validator's own home is a new folder under its `tmp`. */
  readonly home: string;
  readonly version: string;
  /** The live core's supervisor: paused while the backup is validated when its core doesn't run. */
  readonly live: Pick<CoreSupervisor, 'endpoint' | 'awaitingKey' | 'pause' | 'resume'>;
  /** The live core's ports (desktop.json): the validator takes neither. */
  readonly ports: () => { readonly port: number; readonly publicPort: number };
  /** The live core's command, for the validator's home. */
  readonly command: (home: string) => CoreLaunchSpec;
  /** The file key this session already unlocked, or null (`FileKeyUnlock.unlocked`): never the unlock gate. */
  readonly sessionKey: () => FileKeyPlan | null;
  /** Aborted when the app is asked to quit while the backup is validated (`RestoreValidation.signal`). */
  readonly signal: AbortSignal;
}

/** `work`, unless the app is asked to quit first: the wait then ends with the signal's reason and the caller cleans up. */
function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const quit = (): void => reject(signal.reason);
    if (signal.aborted) quit();
    else signal.addEventListener('abort', quit, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', quit));
  });
}

/**
 * Starts the validator and returns it once it is ready; `close` stops it, removes its home and lets the live core
 * start again. Nothing here waits for the person. A restore asked for while the live core's start still waits for its
 * file key, that is before GateRook is unlocked, is refused: pausing the live core would wait for that start, and
 * unlocking is refused while a restore runs, so the wait would never end. The validator itself gets the session's file
 * key without asking the gate or the OS key store, so it opens no prompt and changes nothing in the live home; without
 * a key in this session the restored master key is written without one, and the next start protects it as it does any
 * cleartext keyset.
 */
export async function startRestoreValidator(o: RestoreValidatorOptions): Promise<RestoreContext> {
  if (o.live.awaitingKey()) throw new Error('Unlock GateRook first, then restore the full backup.');
  o.signal.throwIfAborted();
  const paused = !o.live.endpoint();
  let home: string | null = null;
  let validator: CoreSupervisor | null = null;
  const stopOnQuit = (): void => {
    void validator?.stop();
  };
  const close = async (): Promise<void> => {
    o.signal.removeEventListener('abort', stopOnQuit);
    try {
      await validator?.stop();
      if (home) rmSync(home, { recursive: true, force: true });
    } finally { if (paused) await o.live.resume(false); }
  };
  try {
    if (paused) await o.live.pause();
    o.signal.throwIfAborted();
    const temporary = join(realpathSync(o.home), 'tmp');
    privateDirectory(temporary);
    home = mkdtempSync(join(temporary, 'full-validator-'));
    const validatorHome = home;
    const live = o.ports();
    const port = await findFreePort(17465, [live.port, live.publicPort]);
    if (port === null) throw new Error('No local port is available for backup validation.');
    const publicPort = await findFreePort(port + 1, [port, live.port, live.publicPort]);
    if (publicPort === null) throw new Error('No second local port is available for backup validation.');
    o.signal.throwIfAborted();
    const helper = new CoreSupervisor({ version: o.version, home: validatorHome, ports: () => ({ port, publicPort }),
      command: () => o.command(validatorHome),
      fileKey: async () => {
        const key = o.sessionKey();
        return key ? { fileKey: key.fileKey, protection: key.protection } : { fileKey: null, protection: 'off' };
      },
      log: () => undefined, restartDelaysMs: [],
    });
    validator = helper;
    const prepared = new Promise<ReadyCore>((resolve, reject) => {
      helper.onReady((core) => resolve(core));
      helper.onState((state) => {
        if (state.kind === 'failed' || state.kind === 'stopped') reject(new Error('The recovery validator could not start. Check the core installation and try again.'));
      });
    });
    await helper.start();
    const core = await unlessAborted(prepared, o.signal);
    o.signal.throwIfAborted();
    // Quit while the backup is validated: the validator goes at once, so the call that waits for its answer fails.
    o.signal.addEventListener('abort', stopOnQuit, { once: true });
    return { home: validatorHome, core, current: () => helper.endpoint(), close };
  } catch (error) {
    await close();
    throw error;
  }
}
