import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  protocol,
  safeStorage,
  session,
  shell,
  type IpcMainInvokeEvent,
  type MessageBoxOptions,
} from 'electron';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { APP_URL, isAppPage, routeAppUrl, serveUi } from '../main/app-protocol.ts';
import { rendererMethods } from './renderer-methods.ts';
import { installBrowser } from './browser.ts';
import { installGrai } from './grai.ts';
import { addDropped, addFolders, SENT_FILES } from './context.ts';
import { Core } from './core.ts';
import { watchDevLauncher } from './dev-launch.ts';
import { selectProfile } from './profile.ts';
import { addFolder, GitHubSignIn, installProgram } from './programs.ts';
import {
  bypassDetail,
  confirmMerge,
  confirmNewPull,
  confirmPull,
  confirmSettings,
  directFolder,
  modes,
  type KnownRun,
  type NewPull,
} from './review-actions.ts';
import { openLink } from './links.ts';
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
  // Tokens have scopes of their own.
  const selection = provider === 'jira' ? 'Projects' : 'Repositories';
  try {
    const { stdout } = await promisify(execFile)(
      '/usr/bin/osascript',
      ['-e', script, '--', `Enter a token to verify ${host} ${email}\n${selection}: ${scope}`],
      { timeout: 120000, maxBuffer: 8192 },
    );
    return { provider, host, scope, email, token: stdout.trim() };
  } catch {
    throw new Error('CANCELLED');
  }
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
  const gitHub = new GitHubSignIn();
  const cancelLogins = () => {
    runners.cancelAll();
    trackerLogins.cancelAll();
    gitHub.cancel();
  };
  wc.on('did-start-navigation', (event) => {
    if (event.isMainFrame && !event.isSameDocument) cancelLogins();
  });
  wc.on('render-process-gone', cancelLogins);
  wc.once('destroyed', cancelLogins);
  let known = new Map<string, KnownRun>();
  let publication: { preview: string; pull: NewPull } | undefined;
  const controls = installBrowser(win, home, (id) => known.has(id), core);
  installGrai(win, core);
  wc.setWindowOpenHandler(openLink((address) => shell.openExternal(address)));
  wc.on('will-navigate', (e) => e.preventDefault());
  wc.on('will-attach-webview', (e) => e.preventDefault());
  const fromPage = (event: IpcMainInvokeEvent) => () =>
    !win.isDestroyed() && event.sender === wc && event.senderFrame === wc.mainFrame && isAppPage(wc.getURL());
  const failure = (e: unknown) => ({
    error: e instanceof Error && /^[A-Z_]{3,32}$/.test(e.message) ? e.message : 'UNAVAILABLE',
  });
  const confirm = (options: MessageBoxOptions) => dialog.showMessageBox(win, options);
  ipcMain.handle('workspace:drop', async (event, paths: unknown) => {
    const valid = fromPage(event);
    try {
      return { value: await addFolders(paths, valid, (path) => addFolder(confirm, path, core, valid)) };
    } catch (e) {
      return failure(e);
    }
  });
  ipcMain.handle('workspace:context-drop', async (event, paths: unknown, files: unknown) => {
    try {
      return { value: await addDropped(paths, files, fromPage(event), core) };
    } catch (e) {
      return failure(e);
    }
  });
  for (const method of rendererMethods) {
    ipcMain.handle('workspace:' + method, async (event, input: Record<string, unknown>) => {
      const valid = fromPage(event);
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
        if (method === 'integration.cancel') return { value: await trackerLogins.cancel(input, core) };
        if (method === 'program.install' || method === 'github.signin') {
          if (!win.isVisible() || !win.isFocused() || !wc.isFocused()) throw new Error('DENIED');
          if (method === 'program.install')
            return { value: await installProgram(confirm, input, core, valid) };
          const desk = {
            ask: confirm,
            copy: (text: string) => clipboard.writeText(text),
            open: (url: string) => shell.openExternal(url),
          };
          return { value: await gitHub.run(input, desk, core, valid) };
        }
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
            title: 'Select the ' + name + ' application or ' + runner,
          });
          if (choice.canceled || !choice.filePaths[0]) throw new Error('CANCELLED');
          data = { id, path: choice.filePaths[0] };
        }
        if (method === 'repository.pick') {
          const selection = await dialog.showOpenDialog(win, {
            properties: ['openDirectory', 'createDirectory'],
            title: 'Choose a folder',
          });
          const path = selection.filePaths[0];
          if (selection.canceled || !path || !valid()) throw new Error('CANCELLED');
          return { value: await addFolder(confirm, path, core, valid) };
        }
        if (method === 'context.pick') {
          const selection = await dialog.showOpenDialog(win, {
            properties: ['openFile', 'multiSelections'],
            title: 'Choose text files to share with the selected agent',
          });
          if (selection.canceled || !selection.filePaths.length) throw new Error('CANCELLED');
          data = { paths: selection.filePaths.slice(0, SENT_FILES), files: input['files'] };
        }
        if (method === 'integration.begin') data = await trackerToken(input);
        if (method === 'repository.trust') {
          const { id, trusted } = input;
          if (typeof id !== 'string' || typeof trusted !== 'boolean') throw new Error('INVALID_INPUT');
          if (trusted && (!win.isVisible() || !win.isFocused() || !wc.isFocused())) throw new Error('DENIED');
          // Exact spellings, because the core also reads others that the preload did not look at.
          data = { id, trusted };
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
            'fast',
            'ultra',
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
          if (!Object.keys(input).every((k) => fields.includes(k)) || !modes.includes(input['mode']))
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
          const bypass = input['mode'] === 'bypass';
          if (direct.length || automatic || bypass) {
            const names = await Promise.all(
              direct.map(async (c) =>
                directFolder(await core.call('private.repository.path', { id: c.id }), c.base),
              ),
            );
            const choice = await dialog.showMessageBox(win, {
              message: bypass
                ? 'Allow commands without approval for this run?'
                : direct.length
                  ? 'Allow direct edits in the original folders?'
                  : 'Allow automatic text edits in isolated worktrees?',
              detail: [
                ...(bypass ? names.map((name) => 'Original folder: ' + name) : names),
                ...(bypass
                  ? bypassDetail
                  : [
                      automatic
                        ? 'The agent can edit text without asking again during this run.'
                        : 'Each edit requires your approval.',
                    ]),
              ].join('\n'),
              buttons: ['Cancel', bypass ? 'Allow commands' : 'Allow edits'],
              defaultId: 0,
              cancelId: 0,
            });
            if (choice.response !== 1) throw new Error('CANCELLED');
          }
          data = { ...input, checkouts, directConfirmed: direct.length > 0 };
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
        if (method === 'run.configure') await confirmSettings(confirm, input, known);
        if (method === 'review.execute') await confirmMerge(confirm, input, known);
        if (method === 'pull.create') {
          if (!publication || publication.preview !== input['preview']) throw new Error('STALE');
          const { pull } = publication;
          publication = undefined;
          await confirmNewPull(confirm, pull);
        }
        if (method === 'pull.merge' || method === 'pull.draft')
          data = await confirmPull(confirm, method, input, core);
        if (!valid()) throw new Error('DENIED');
        const value = await core.call(method, data);
        if (method === 'pull.preview') publication = value as typeof publication;
        if (method === 'workspace.snapshot')
          known = new Map((value as { runs: KnownRun[] }).runs.map((r) => [r.id, r]));
        return { value };
      } catch (e) {
        return failure(e);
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
