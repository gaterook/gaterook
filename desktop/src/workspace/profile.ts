import { join, resolve } from 'node:path';

// Electron uses the application name for the macOS Safe Storage item.
// Select it before readiness or session creation, together with its matching home.
export function selectProfile(
  app: { readonly isPackaged: boolean; setName(name: string): void },
  bundleDir: string,
  userHome: string,
  /** The profile that the start of a development build names. An installed application has only one. */
  devHome?: string,
  /** Only the standalone test build sets this, at build time. */
  copyId?: string,
) {
  if (copyId) {
    if (app.isPackaged || !/^[a-f0-9]{16}$/.test(copyId)) throw new Error('Invalid test runtime');
    // An ad hoc signature changes with each build. Never request a key from another copy.
    app.setName('GateRook Test ' + copyId);
    // The entry point is in GateRook Test.app/Contents/Resources/app/workspace.
    return resolve(bundleDir, '../../../../../profile');
  }
  if (app.isPackaged) {
    app.setName('GateRook');
    return join(userHome, '.gaterook');
  }
  // A preview key may belong to another Keychain identity. Never try it
  // under this name or switch to the installed application's key on error.
  app.setName('GateRook Workspace Dev');
  return devHome || resolve(bundleDir, '../../.dev/workspace-dev');
}
