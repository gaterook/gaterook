import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  protocol,
  safeStorage,
  screen,
  session,
  shell,
  type IpcMainInvokeEvent,
  type MessageBoxOptions,
} from 'electron';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { APP_URL, isAppPage, routeAppUrl, serveUi } from '../main/app-protocol.ts';
import { confirmAssist, confirmRelease, consentTo, type AssistSettings, type KnownRelease } from './assist.ts';
import { installBackground } from './background-window.ts';
import { rendererMethods } from './renderer-methods.ts';
import { installBrowser } from './browser.ts';
import { installComputer } from './computer-window.ts';
import { installGrai } from './grai.ts';
import { addDropped, addFolders, addPasted, SENT_FILES } from './context.ts';
import { Core } from './core.ts';
import { installNotices } from './notices-window.ts';
import { watchDevLauncher } from './dev-launch.ts';
import { selectProfile } from './profile.ts';
import { addFolder, GitHubSignIn, installProgram } from './programs.ts';
import {
  confirmEdits,
  confirmDeletion,
  confirmNewPull,
  confirmPull,
  confirmRepositories,
  confirmSettings,
  latest,
  modes,
  selections,
  type KnownRun,
  type NewPull,
} from './review-actions.ts';
import { openExternalLink, openLink, safeDownloadName, validateExternalUrl } from './links.ts';
import { RunnerActions, selectedApp } from './runner.ts';
import { endWith, openBehind, secondCopy, startedByHost, takeClicks } from './second-copy.ts';
import { TrackerLogins } from './tracker-login.ts';
import { tokenRequest } from './tracker-token.ts';
import { isRunnerButton } from './runner-click.ts';
import { requestTransfer, verifyImportedTracker } from './transfer.ts';

import {
  findDangerousEnv,
  findDangerousSwitches,
  sanitizeEnvironment,
  REFUSED_EXIT_CODE,
} from '../main/switches.ts';

/** The commit that this was built from. */
declare const BUILD: string;
/** A standalone development build made for workspace_computer. */
declare const COMPUTER_COPY: string;
const copyId = typeof COMPUTER_COPY === 'string' ? COMPUTER_COPY : '';

const refused = [
  ...findDangerousSwitches(process.argv, (name) => app.commandLine.hasSwitch(name), {
    allowNoSandbox: false,
  }),
  ...findDangerousEnv(process.env),
];
sanitizeEnvironment(process.env);
if (refused.length) process.exit(REFUSED_EXIT_CODE);
const launchDir = process.env['GW_DEV_LAUNCH_DIR'];
const devHome = process.env['GW_DEV_HOME'];
const started = startedByHost(process.env);
/** Set in a second copy, whose window agents use while it stays in the background. */
const forAgents = !app.isPackaged && (!!started || !!copyId);
/** The copy for tests looks like the GateRook that works beside it, so it says what it is. */
const forTests = forAgents || (!app.isPackaged && !!process.env['GW_DEV_TEST']);
delete process.env['GW_DEV_TEST'];
delete process.env['GW_DEV_LAUNCH_DIR'];
delete process.env['GW_DEV_LAUNCH_CWD'];
delete process.env['GW_DEV_HOME'];
if (forAgents && started) endWith(started.host, () => app.quit());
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
const home = selectProfile(app, __dirname, homedir(), devHome, copyId);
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
async function launch() {
  // Both copies have the same icon in the Dock.
  if (forTests) app.dock?.setBadge('Test');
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
  const serve = (address: string) => serveUi(join(__dirname, 'ui'), routeAppUrl(new URL(address)));
  protocol.handle('app', (req) => serve(req.url));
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
      // An agent also sees a window that others cover.
      backgroundThrottling: !forAgents,
    },
  });
  // Match the original desktop's first presentation. Subsequent shows
  // preserve a restored window's size, including on a second display.
  win.once('ready-to-show', () => {
    if (win.isDestroyed()) return;
    if (forAgents) return openBehind(win, screen.getDisplayMatching(win.getBounds()).workArea, started?.above);
    win.maximize();
    win.show();
    win.focus();
  });
  const wc = win.webContents;
  if (forAgents) void takeClicks(wc);
  // The title of a development build tells what runs, for example to an agent that tests it.
  if (!app.isPackaged)
    win.on('page-title-updated', (event, title) => {
      event.preventDefault();
      win.setTitle([title, forTests && 'Test', copyId, BUILD].filter(Boolean).join(' · '));
    });
  if (forTests) {
    const mark = '.gw-titlebar__title::after { content: " · Test"; color: var(--gw-color-warning-fg) }';
    wc.on('dom-ready', () => void wc.insertCSS(mark));
  }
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
  // An agent can test a development build in a page of its own, which has only the rights that OwnPage names.
  const pages = app.isPackaged || forAgents ? undefined : { build: BUILD, preload: join(__dirname, 'preload.cjs'), serve };
  let [asked, answered] = [0, 0];
  /** Reads the state, and keeps the runs in it. */
  const snapshot = async (input: object) => {
    const turn = ++asked;
    const value = (await core.call('workspace.snapshot', input)) as { runs: KnownRun[] };
    // An answer that a newer one has overtaken would take back what that one has brought.
    if (turn > answered) {
      answered = turn;
      known = latest(known, value.runs);
      background?.follow([...known.values()]);
    }
    return value;
  };
  const assistance = async () => (await core.call('assist.get', {})) as AssistSettings & { releases: KnownRelease[] };
  /** Turning Assist on asks for the same rights as its mode, so nobody gets the question twice. */
  const consent = async (mode: unknown, project: unknown) => (mode === 'assist' ? consentTo(await assistance(), project) : undefined);
  const projectNames = async () => {
    const { projects } = (await core.call('workspace.snapshot', {})) as { projects: { id: string; name: string }[] };
    return new Map(projects.map(({ id, name }) => [id, name]));
  };
  const learns = async (id: string) => {
    if (!known.has(id)) await snapshot({});
    return known.has(id);
  };
  const controls = installBrowser(win, home, (id) => known.has(id), core, pages, learns);
  installGrai(win, core);
  // The person works in another window than a copy for agents, whose icon says what it is.
  if (!forAgents) installNotices(win, (id) => known.has(id), forTests ? 'Test' : '');
  // Assist goes on while the window is closed. A copy for agents ends with its host.
  const background = forAgents ? undefined : installBackground(win, core, __dirname);
  installComputer(win, core, (id) => known.has(id), {
    off: forAgents,
    copy: app.isPackaged ? undefined : secondCopy(join(__dirname, 'main.cjs'), home),
  });
  // What an agent opens in a copy takes the keyboard from nobody.
  const openOutside = (address: string) => shell.openExternal(address, { activate: !forAgents || win.isFocused() });
  wc.setWindowOpenHandler(openLink(openOutside));
  wc.on('will-navigate', (e) => e.preventDefault());
  wc.on('will-attach-webview', (e) => e.preventDefault());
  const fromPage = (event: IpcMainInvokeEvent) => () =>
    !win.isDestroyed() && event.sender === wc && event.senderFrame === wc.mainFrame && isAppPage(wc.getURL());
  /** A click counts only in the window that the person looks at. */
  const attended = () => win.isVisible() && win.isFocused() && wc.isFocused();
  /** In a copy for agents their clicks count too, but not where the person decides about accounts, programs or folders. */
  const used = () => forAgents || attended();
  const failure = (e: unknown) => ({
    error: e instanceof Error && /^[A-Z_]{3,32}$/.test(e.message) ? e.message : 'UNAVAILABLE',
  });
  const confirm = (options: MessageBoxOptions) => dialog.showMessageBox(win, options);
  const path = (id: string) => core.call('private.repository.path', { id });
  ipcMain.handle('workspace:drop', async (event, paths: unknown) => {
    const valid = fromPage(event);
    try {
      return { value: await addFolders(paths, valid, (path) => addFolder(confirm, path, core, valid)) };
    } catch (e) {
      return failure(e);
    }
  });
  ipcMain.handle('workspace:context-drop', async (event, paths: unknown, files: unknown, ticket: unknown) => {
    try {
      return { value: await addDropped(paths, files, ticket, fromPage(event), core) };
    } catch (e) {
      return failure(e);
    }
  });
  ipcMain.handle(
    'workspace:context-paste',
    async (event, paths: unknown, pictures: unknown, files: unknown, ticket: unknown) => {
      try {
        return { value: await addPasted(paths, pictures, files, ticket, fromPage(event), core) };
      } catch (e) {
        return failure(e);
      }
    },
  );
  const openInBrowser = openExternalLink(openOutside);
  ipcMain.handle('workspace:link-open', async (event, input: unknown) => {
    const page = controls.page(event);
    if (page) return page('link.open', input);
    try {
      if (!fromPage(event)() || !used() || !input || typeof input !== 'object' || Array.isArray(input))
        throw new Error('DENIED');
      const safe = validateExternalUrl((input as Record<string, unknown>)['url']);
      if (!safe) throw new Error('INVALID_INPUT');
      try {
        const resolved = (await core.call('issue.resolve', { url: safe })) as { id?: string } | null;
        if (resolved?.id) return { value: { ticket: resolved.id } };
      } catch {
        // Fall through to opening the validated external link in the system browser.
      }
      await openInBrowser(safe);
      return { value: { opened: true } };
    } catch (e) {
      return failure(e);
    }
  });
  ipcMain.handle('workspace:issue-download', async (event, input: unknown) => {
    const page = controls.page(event);
    if (page) return page('issue.download', input);
    try {
      if (!fromPage(event)() || !used() || !input || typeof input !== 'object' || Array.isArray(input))
        throw new Error('DENIED');
      const { id, file, name } = input as Record<string, unknown>;
      if (typeof id !== 'string' || !id || typeof file !== 'string' || !/^[1-9][0-9]{0,19}$/.test(file))
        throw new Error('INVALID_INPUT');
      const choice = await dialog.showSaveDialog(win, {
        defaultPath: join(app.getPath('downloads'), safeDownloadName(name)),
      });
      if (choice.canceled || !choice.filePath) throw new Error('CANCELLED');
      if (!fromPage(event)()) throw new Error('DENIED');
      return { value: await core.call('private.issue.download', { id, file, path: choice.filePath }) };
    } catch (e) {
      return failure(e);
    }
  });
  for (const method of rendererMethods) {
    ipcMain.handle('workspace:' + method, async (event, input: Record<string, unknown>, pressed: unknown) => {
      const page = controls.page(event);
      if (page) return page(method, input);
      const valid = fromPage(event);
      try {
        if (!valid() || !input || typeof input !== 'object' || Array.isArray(input))
          throw new Error('DENIED');
        if (method === 'agent.list') return { value: await runners.list(input, core, valid) };
        if (isRunnerButton(method)) {
          if (!attended()) throw new Error('DENIED');
          selectedApp(input);
        }
        if (method === 'integration.begin' || method === 'integration.result') {
          if (!attended()) throw new Error('DENIED');
          if (method === 'integration.begin' && Object.hasOwn(input, 'method'))
            return { value: await trackerLogins.begin(input, core, valid, () => controls.revoke()) };
        }
        if (method === 'integration.cancel') return { value: await trackerLogins.cancel(input, core) };
        if (method === 'program.install' || method === 'github.signin') {
          if (!attended()) throw new Error('DENIED');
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
            'check.stop',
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
          const ticket = input['ticket'] === true;
          const selection = await dialog.showOpenDialog(win, {
            properties: ['openFile', 'multiSelections'],
            title: ticket
              ? 'Choose files to attach to the ticket'
              : 'Choose text files and pictures to share with the selected agent',
          });
          if (selection.canceled || !selection.filePaths.length) throw new Error('CANCELLED');
          data = { paths: selection.filePaths.slice(0, SENT_FILES), files: input['files'], ticket };
        }
        if (method === 'integration.begin') data = tokenRequest(input);
        if (method === 'instructions.save' && !attended()) throw new Error('DENIED');
        if (method === 'repository.trust') {
          const { id, trusted } = input;
          if (typeof id !== 'string' || typeof trusted !== 'boolean') throw new Error('INVALID_INPUT');
          if (trusted && !attended()) throw new Error('DENIED');
          // Exact spellings, because the core also reads others that the preload did not look at.
          data = { id, trusted };
        }
        if (method === 'repository.index') {
          const { id, enabled } = input;
          if (typeof id !== 'string' || typeof enabled !== 'boolean') throw new Error('INVALID_INPUT');
          if (enabled) {
            const directory = await path(id);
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
            'idea',
            'text',
            'files',
            'base',
            'head',
            'branch',
            'checkouts',
          ];
          if (!Object.keys(input).every((k) => fields.includes(k)) || !modes.includes(input['mode']))
            throw new Error('INVALID_INPUT');
          const checkouts = selections(input['checkouts'] ?? []);
          const direct = checkouts.filter((c) => c.direct);
          await confirmEdits(confirm, direct, input['mode'], path, known, await consent(input['mode'], input['project']));
          data = { ...input, checkouts, directConfirmed: direct.length > 0 };
        }
        if (method === 'assist.save')
          data = await confirmAssist(confirm, attended, await assistance(), input, projectNames);
        if (method === 'assist.release')
          data = await confirmRelease(confirm, attended, async () => (await assistance()).releases, input);
        if (method === 'run.checkouts.set') data = await confirmRepositories(confirm, input, known, path);
        if (method === 'run.configure')
          await confirmSettings(confirm, input, known, await consent(input['mode'], known.get(String(input['id']))?.project));
        if (method === 'run.delete')
          data = await confirmDeletion(confirm, input, known, pressed === true && used());
        if (method === 'pull.create') {
          if (!publication || publication.preview !== input['preview']) throw new Error('STALE');
          const { pull } = publication;
          publication = undefined;
          data = await confirmNewPull(confirm, input, pull);
        }
        if (method === 'pull.merge' || method === 'pull.draft')
          data = await confirmPull(confirm, method, input, core);
        if (!valid()) throw new Error('DENIED');
        const value = method === 'workspace.snapshot' ? await snapshot(data) : await core.call(method, data);
        if (method === 'pull.preview') publication = value as typeof publication;
        if (method.startsWith('assist.')) background?.settle(value);
        if (method === 'run.delete') {
          known.delete(String(input['id']));
          controls.end(String(input['id']));
        }
        // The next question has to describe the run as it is from now on.
        if (method === 'run.configure' || method === 'run.checkouts.set')
          known = new Map([...known, ...latest(known, [value as KnownRun])]);
        return { value };
      } catch (e) {
        return failure(e);
      }
    });
  }
  await win.loadURL(APP_URL);
}
if (!app.requestSingleInstanceLock()) {
  // No window opens, so the terminal says why.
  if (!app.isPackaged)
    console.error('GateRook already runs with the profile ' + home + '. Another copy needs its own: npm start -- --home <folder>');
  app.quit();
} else {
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
