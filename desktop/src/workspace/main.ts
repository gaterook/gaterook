import { app, BrowserWindow, dialog, ipcMain, protocol, safeStorage, session } from 'electron';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { APP_URL, isAppPage, routeAppUrl, serveUi } from '../main/app-protocol.ts';
import { rendererMethods } from './renderer-methods.ts';
import { installBrowser } from './browser.ts';
import { installGrai } from './grai.ts';
import { Core } from './core.ts';
import { watchDevLauncher } from './dev-launch.ts';
import { selectProfile } from './profile.ts';
import { RunnerActions, selectedApp } from './runner.ts';
import { TrackerLogins } from './tracker-login.ts';
import { isRunnerButton } from './runner-click.ts';
import { requestTransfer, verifyImportedTracker } from './transfer.ts';

import {
  findDangerousEnv,
  findDangerousSwitches,
  sanitizeEnvironment,
  REFUSED_EXIT_CODE,
} from '../main/switches.ts';

const refused = [
  ...findDangerousSwitches(process.argv, (name) => app.commandLine.hasSwitch(name), {
    allowNoSandbox: false,
  }),
  ...findDangerousEnv(process.env),
];
sanitizeEnvironment(process.env);
if (refused.length) process.exit(REFUSED_EXIT_CODE);
const launchDir = process.env['GW_DEV_LAUNCH_DIR'];
delete process.env['GW_DEV_LAUNCH_DIR'];
delete process.env['GW_DEV_LAUNCH_CWD'];
if (
  process.platform === 'darwin' &&
  !app.isPackaged &&
  launchDir &&
  dirname(launchDir) === tmpdir() &&
  /^gw-dev-[a-zA-Z0-9]{6}$/.test(basename(launchDir))
) {
  process.on('exit', (code) => {
    try {
      writeFileSync(join(launchDir, 'exit-code'), String(code), { flag: 'wx', mode: 0o600 });
    } catch {
      /* The launcher closed first. */
    }
  });
  watchDevLauncher(process.stdin, () => app.quit());
}
const home = selectProfile(app, __dirname, homedir());
mkdirSync(home, { recursive: true, mode: 0o700 });
if (realpathSync(home) !== home) throw new Error('Invalid workspace location');
if (app.isPackaged) {
  const storageRoot = join(home, 'workspace');
  mkdirSync(storageRoot, { recursive: true, mode: 0o700 });
  if (realpathSync(storageRoot) !== storageRoot) throw new Error('Invalid workspace location');
}
app.setPath('userData', join(home, app.isPackaged ? 'workspace/electron-v3' : 'electron'));
app.enableSandbox();
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);
const core = new Core();
async function key() {
  const path = join(home, app.isPackaged ? 'workspace/profile.key' : 'profile.key');
  if (
    !(await safeStorage.isAsyncEncryptionAvailable()) ||
    (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')
  )
    throw new Error('INTEGRITY');
  if (!existsSync(path)) {
    if (existsSync(join(home, 'workspace', 'v1', 'workspace.db'))) throw new Error('INTEGRITY');
    writeFileSync(
      path,
      await safeStorage.encryptStringAsync(
        JSON.stringify({ profile: randomUUID(), key: randomBytes(32).toString('base64') }),
      ),
      { flag: 'wx', mode: 0o600 },
    );
  }
  if (!lstatSync(path).isFile()) throw new Error('INTEGRITY');
  return JSON.parse((await safeStorage.decryptStringAsync(readFileSync(path))).result) as {
    profile: string;
    key: string;
  };
}
async function trackerToken(args: Record<string, unknown>) {
  const { provider, host, scope, email } = args;
  if (process.platform !== 'darwin') throw new Error('INCOMPATIBLE');
  if (
    typeof host !== 'string' ||
    typeof scope !== 'string' ||
    typeof email !== 'string' ||
    !/^[\w., /-]{1,512}$/.test(scope) ||
    !/^[a-zA-Z0-9._+@-]{0,254}$/.test(email) ||
    !(
      (provider === 'github' && host === 'github.com') ||
      (provider === 'jira' && /^[a-z0-9-]+\.atlassian\.net$/.test(host))
    )
  )
    throw new Error('DENIED');
  const script =
    'on run argv\nreturn text returned of (display dialog (item 1 of argv) with title "GateRook" default answer "" with hidden answer buttons {"Cancel", "Verify"} default button "Verify" cancel button "Cancel")\nend run';
  try {
    const { stdout } = await promisify(execFile)(
      '/usr/bin/osascript',
      ['-e', script, '--', 'Enter a token to verify ' + host + ' ' + email + '\nScopes: ' + scope],
      { timeout: 120000, maxBuffer: 8192 },
    );
    return { provider, host, scope, email, token: stdout.trim() };
  } catch {
    throw new Error('CANCELLED');
  }
}
// The core's own record of a run. The renderer supplies only its identifier.
interface KnownRun {
  id: string;
  title: string;
  checkouts: { id: string; name: string; base: string; branch: string; direct: boolean }[] | null;
}
async function launch() {
  const credentials = await key();
  const storage = Buffer.from(credentials.key, 'base64');
  try {
    const binaries = app.isPackaged ? join(process.resourcesPath, 'workspace') : __dirname;
    await core.start(binaries, home, storage, credentials.profile);
  } finally {
    storage.fill(0);
  }
  // Only the unlocked desktop starts local discovery. Hub availability
  // must not delay the workspace or any tracker and coding app workflows.
  void core.call('private.services.start', {}).catch(() => {});
  protocol.handle('app', (req) => serveUi(join(__dirname, 'ui'), routeAppUrl(new URL(req.url))));
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, cb) => cb(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  const win = new BrowserWindow({
    show: false,
    width: 1320,
    height: 880,
    minWidth: 780,
    minHeight: 560,
    title: 'GateRook',
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    // Expose the native button bounds to the kit's env(titlebar-area-*) insets, including at page zoom.
    titleBarOverlay: { height: 40 },
    ...(process.platform === 'darwin' ? { trafficLightPosition: { x: 16, y: 13 } } : {}),
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      preload: join(__dirname, 'preload.cjs'),
    },
  });
  // Match the original desktop's first presentation. Subsequent shows
  // preserve a restored window's size, including on a second display.
  win.once('ready-to-show', () => {
    if (win.isDestroyed()) return;
    win.maximize();
    win.show();
    win.focus();
  });
  const wc = win.webContents;
  if (process.platform !== 'darwin') {
    wc.ipc.on('workspace:titlebar-theme', (event, dark: unknown) => {
      if (event.senderFrame !== wc.mainFrame || !isAppPage(wc.getURL()) || typeof dark !== 'boolean') return;
      // Match the kit's surface and primary text, including when the app overrides the OS theme.
      win.setTitleBarOverlay({
        color: dark ? '#12151C' : '#FFFFFF',
        symbolColor: dark ? '#E7E9EE' : '#11141A',
      });
    });
  }
  const runners = new RunnerActions();
  const trackerLogins = new TrackerLogins();
  const cancelLogins = () => {
    runners.cancelAll();
    trackerLogins.cancelAll();
  };
  wc.on('did-start-navigation', (event) => {
    if (event.isMainFrame && !event.isSameDocument) cancelLogins();
  });
  wc.on('render-process-gone', cancelLogins);
  wc.once('destroyed', cancelLogins);
  let known = new Map<string, KnownRun>();
  let publication:
    | {
        preview: string;
        pull: {
          scope: string;
          account: string;
          title: string;
          body: string;
          draft: boolean;
          head: string;
          headSHA: string;
          base: string;
          baseSHA: string;
        };
      }
    | undefined;
  const controls = installBrowser(win, home, (id) => known.has(id), core);
  installGrai(win, core);
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (e) => e.preventDefault());
  wc.on('will-attach-webview', (e) => e.preventDefault());
  ipcMain.handle('workspace:drop', async (event, path: unknown) => {
    const valid = () =>
      !win.isDestroyed() &&
      event.sender === wc &&
      event.senderFrame === wc.mainFrame &&
      isAppPage(wc.getURL());
    if (!valid() || typeof path !== 'string' || !path || path !== resolve(path) || /[\x00-\x1f]/.test(path))
      return { error: 'DENIED' };
    const choice = await dialog.showMessageBox(win, {
      message: 'Allow GateRook to inspect this repository?',
      detail: path,
      buttons: ['Cancel', 'Choose folder'],
      defaultId: 0,
      cancelId: 0,
    });
    if (choice.response !== 1 || !valid()) return { error: 'CANCELLED' };
    try {
      return { value: await core.call('repository.pick', { path }) };
    } catch {
      return { error: 'DENIED' };
    }
  });
  for (const method of rendererMethods) {
    ipcMain.handle('workspace:' + method, async (event, input: Record<string, unknown>) => {
      const valid = () =>
        !win.isDestroyed() &&
        event.sender === wc &&
        event.senderFrame === wc.mainFrame &&
        isAppPage(wc.getURL());
      try {
        if (!valid() || !input || typeof input !== 'object' || Array.isArray(input))
          throw new Error('DENIED');
        if (method === 'agent.list') return { value: await runners.list(input, core, valid) };
        if (isRunnerButton(method)) {
          if (!win.isVisible() || !win.isFocused() || !wc.isFocused()) throw new Error('DENIED');
          selectedApp(input);
        }
        const browserLogin = method === 'integration.begin' && Object.hasOwn(input, 'method');
        if (browserLogin || method === 'integration.result') {
          if (!win.isVisible() || !win.isFocused() || !wc.isFocused()) throw new Error('DENIED');
          if (browserLogin)
            return { value: await trackerLogins.begin(input, core, valid, () => controls.revoke()) };
        }
        if (method === 'integration.cancel')
          return { value: await trackerLogins.cancel(input, core) };
        let data: object = input;
        if (
          [
            'run.stop',
            'agent.disconnect',
            'agent.connect',
            'agent.switch',
            'agent.install',
            'agent.open',
            'agent.locate',
            'migration.transfer',
            'migration.verify',
            'integration.begin',
            'integration.disconnect',
          ].includes(method)
        )
          await controls.revoke();
        if (method === 'migration.verify') {
          const value = await verifyImportedTracker(
            (options) => dialog.showMessageBox(win, options),
            input,
            valid,
            core,
          );
          return { value };
        }
        if (method === 'migration.transfer') {
          if (!valid()) throw new Error('DENIED');
          const value = await requestTransfer(
            (options) => dialog.showMessageBox(win, options),
            input,
            valid,
            core,
          );
          return { value };
        }
        if (
          method === 'agent.connect' ||
          method === 'agent.switch' ||
          method === 'agent.cancel' ||
          method === 'agent.open' ||
          method === 'agent.install' ||
          method === 'agent.disconnect'
        ) {
          return { value: await runners.run(method, input, core, valid) };
        }
        if (method === 'agent.locate') {
          const { id, name, runner } = selectedApp(input);
          if (!valid()) throw new Error('DENIED');
          const choice = await dialog.showOpenDialog(win, {
            properties: ['openFile'],
            title: 'Select the signed ' + name + ' application or ' + runner,
          });
          if (choice.canceled || !choice.filePaths[0]) throw new Error('CANCELLED');
          data = { id, path: choice.filePaths[0] };
        }
        if (method === 'repository.pick' || method === 'context.pick') {
          const selection = await dialog.showOpenDialog(win, {
            properties: method === 'repository.pick' ? ['openDirectory'] : ['openFile', 'multiSelections'],
            title:
              method === 'repository.pick'
                ? 'Choose a Git repository'
                : 'Choose text files to share with the selected agent',
          });
          if (selection.canceled || !selection.filePaths.length) throw new Error('CANCELLED');
          data =
            method === 'repository.pick' ? { path: selection.filePaths[0] } : { paths: selection.filePaths };
        }
        if (method === 'integration.begin') data = await trackerToken(input);
        if (method === 'pull.create') {
          if (!publication || publication.preview !== input['preview']) throw new Error('STALE');
          const { pull: p } = publication;
          publication = undefined;
          const answer = await dialog.showMessageBox(win, {
            message: 'Open a ' + (p.draft ? 'draft ' : '') + 'pull request as ' + p.account + '?',
            detail: [
              p.scope,
              p.head + ' (' + p.headSHA + ') → ' + p.base + ' (' + p.baseSHA + ')',
              p.title,
              p.body,
            ].join('\n'),
            buttons: ['Cancel', 'Create pull request'],
            defaultId: 0,
            cancelId: 0,
          });
          if (answer.response !== 1) throw new Error('CANCELLED');
        }
        if (method === 'repository.index') {
          const { id, enabled } = input;
          if (typeof id !== 'string' || typeof enabled !== 'boolean') throw new Error('INVALID_INPUT');
          if (enabled) {
            const directory = await core.call('private.repository.path', { id });
            const choice = await dialog.showMessageBox(win, {
              message: 'Allow indexing for ' + JSON.stringify(directory) + '?',
              detail:
                'GateRook reads committed file names from Git. It saves the index in the encrypted workspace database on this computer. File contents are excluded. Disable indexing to stop reads and hide results.',
              buttons: ['Cancel', 'Allow indexing'],
              defaultId: 0,
              cancelId: 0,
            });
            if (choice.response !== 1) throw new Error('CANCELLED');
          }
          data = { id, enabled };
        }
        if (method === 'run.start') {
          // Reconstruct using exact spellings. JSON keys accepted case-insensitively
          // by the core must never bypass a native confirmation.
          const fields = [
            'id',
            'revision',
            'draftID',
            'draftRevision',
            'agent',
            'mode',
            'model',
            'effort',
            'project',
            'projectRevision',
            'ticket',
            'text',
            'files',
            'base',
            'head',
            'branch',
            'checkouts',
          ];
          if (
            !Object.keys(input).every((k) => fields.includes(k)) ||
            !['auto', 'manual'].includes(String(input['mode']))
          )
            throw new Error('INVALID_INPUT');
          const rows = input['checkouts'] ?? [];
          if (!Array.isArray(rows) || rows.length > 16) throw new Error('INVALID_INPUT');
          const checkouts = rows.map((r) => {
            if (
              !r ||
              typeof r.id !== 'string' ||
              typeof r.base !== 'string' ||
              typeof r.head !== 'string' ||
              typeof r.direct !== 'boolean'
            )
              throw new Error('INVALID_INPUT');
            return { id: r.id, base: r.base, head: r.head, direct: r.direct };
          });
          const direct = checkouts.filter((c) => c.direct);
          const automatic = input['mode'] === 'auto';
          if (direct.length || automatic) {
            const names = await Promise.all(
              direct.map(
                async (c) =>
                  JSON.stringify(await core.call('private.repository.path', { id: c.id })) +
                  ' · ' +
                  JSON.stringify(c.base),
              ),
            );
            const choice = await dialog.showMessageBox(win, {
              message: direct.length
                ? 'Allow direct edits in the original folders?'
                : 'Allow automatic text edits in isolated worktrees?',
              detail: [
                ...names,
                automatic
                  ? 'The agent can edit text without asking again during this run.'
                  : 'Each edit requires your approval.',
              ].join('\n'),
              buttons: ['Cancel', 'Allow edits'],
              defaultId: 0,
              cancelId: 0,
            });
            if (choice.response !== 1) throw new Error('CANCELLED');
          }
          data = { ...input, checkouts, directConfirmed: direct.length > 0 };
        }
        if (method === 'run.configure') {
          // Automatic edits need the same native consent as at the start of a run.
          const fields = ['id', 'revision', 'mode', 'model', 'effort'];
          const run = known.get(String(input['id']));
          if (
            !run ||
            !Object.keys(input).every((k) => fields.includes(k)) ||
            !['auto', 'manual', undefined].includes(input['mode'] as string | undefined)
          )
            throw new Error('INVALID_INPUT');
          if (input['mode'] === 'auto') {
            const choice = await dialog.showMessageBox(win, {
              message: 'Allow automatic text edits for this run?',
              detail: [
                run.title,
                ...(run.checkouts ?? [])
                  .filter((c) => c.direct)
                  .map((c) => 'Original folder: ' + JSON.stringify(c.name) + ' · ' + JSON.stringify(c.base)),
                'The agent can edit text without asking again, starting with your next message.',
              ].join('\n'),
              buttons: ['Cancel', 'Allow edits'],
              defaultId: 0,
              cancelId: 0,
            });
            if (choice.response !== 1) throw new Error('CANCELLED');
          }
        }
        if (method === 'run.stop') {
          const choice = await dialog.showMessageBox(win, {
            message: 'Stop this run?',
            detail: 'Changes already made will be kept.',
            buttons: ['Cancel', 'Stop'],
            defaultId: 0,
            cancelId: 0,
          });
          if (choice.response !== 1) throw new Error('CANCELLED');
        }
        if (method === 'review.execute') {
          const run = known.get(String(input['id']));
          const checkout = run?.checkouts?.find((c) => c.id === input['folder']);
          const target = input['target'];
          if (!run || !checkout || typeof target !== 'string' || !target || target.length > 250)
            throw new Error('INVALID_INPUT');
          const answer = await dialog.showMessageBox(win, {
            message: 'Merge the reviewed commits into ' + JSON.stringify(target) + '?',
            detail: [
              run.title,
              JSON.stringify(checkout.name) + ' · ' + JSON.stringify(checkout.branch),
              'A branch with newer work gets a merge commit. Nothing is pushed.',
            ].join('\n'),
            buttons: ['Cancel', 'Merge'],
            defaultId: 0,
            cancelId: 0,
          });
          if (answer.response !== 1) throw new Error('CANCELLED');
        }
        if (!valid()) throw new Error('DENIED');
        const value = await core.call(method, data);
        if (method === 'pull.preview') publication = value as typeof publication;
        if (method === 'workspace.snapshot')
          known = new Map((value as { runs: KnownRun[] }).runs.map((r) => [r.id, r]));
        return { value };
      } catch (e) {
        return { error: e instanceof Error && /^[A-Z_]{3,32}$/.test(e.message) ? e.message : 'UNAVAILABLE' };
      }
    });
  }
  await win.loadURL(APP_URL);
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('before-quit', () => core.stop());
  app.on('window-all-closed', () => app.quit());
  app
    .whenReady()
    .then(launch)
    .catch(() => {
      dialog.showErrorBox(
        'GateRook',
        'Could not unlock or start the workspace. Check OS key storage, the local build and other running instances.',
      );
      app.quit();
    });
}
