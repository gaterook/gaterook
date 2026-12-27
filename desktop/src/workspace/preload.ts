import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { FileDrop, FilePaste, fitted, SENT_FOLDERS } from './context.ts';
import { rendererMethods } from './renderer-methods.ts';
import { isRunnerButton, RunnerClick } from './runner-click.ts';

const clicks = new RunnerClick();
window.addEventListener('click', (event) => clicks.capture(event), true);
const drops = new FileDrop();
window.addEventListener('drop', (event) => drops.capture(event), true);
const pastes = new FilePaste((file) => webUtils.getPathForFile(file));
window.addEventListener('paste', (event) => pastes.capture(event), true);

contextBridge.exposeInMainWorld('workspaceTitlebar', true);
if (process.platform !== 'darwin') {
  window.addEventListener('gw-theme-change', () =>
    ipcRenderer.send('workspace:titlebar-theme', document.documentElement.dataset.theme === 'dark'),
  );
}

contextBridge.exposeInMainWorld(
  'workspace',
  Object.fromEntries([
    [
      'repository.drop',
      () => {
        const paths = drops.take(SENT_FOLDERS).map((file) => webUtils.getPathForFile(file));
        return ipcRenderer.invoke('workspace:drop', paths);
      },
    ],
    [
      'context.drop',
      ({ files, ticket }: { files: readonly string[]; ticket?: boolean }) => {
        const paths = drops.take().map((file) => webUtils.getPathForFile(file));
        return ipcRenderer.invoke('workspace:context-drop', paths, files, ticket);
      },
    ],
    [
      'context.paste',
      async ({ files, ticket }: { files: readonly string[]; ticket?: boolean }) => {
        const { paths, pictures } = pastes.take();
        try {
          const data = await Promise.all(pictures.map(fitted));
          return await ipcRenderer.invoke('workspace:context-paste', paths, data, files, ticket);
        } catch (e) {
          return { error: e instanceof Error && e.message === 'LIMIT' ? 'LIMIT' : 'DENIED' };
        }
      },
    ],
    [
      'link.open',
      (input: object) =>
        clicks.take('link.open', input)
          ? ipcRenderer.invoke('workspace:link-open', input)
          : Promise.resolve({ error: 'DENIED' }),
    ],
    [
      'issue.download',
      (input: object) =>
        clicks.take('issue.download', input)
          ? ipcRenderer.invoke('workspace:issue-download', input)
          : Promise.resolve({ error: 'DENIED' }),
    ],
    ...rendererMethods.map((method) => [
      method,
      (input: object) => {
        // Only taking trust in a folder away needs no click.
        const trust = method === 'repository.trust' && (input as { trusted?: unknown } | null)?.trusted !== false;
        if (
          (isRunnerButton(method) ||
            trust ||
            method === 'instructions.save' ||
            method === 'integration.begin' ||
            method === 'integration.result') &&
          !clicks.take(method, input)
        )
          return Promise.resolve({ error: 'DENIED' });
        return ipcRenderer.invoke('workspace:' + method, input);
      },
    ]),
    [
      'run.delete',
      // The main process asks about a deletion that this press does not confirm.
      (input: object) => ipcRenderer.invoke('workspace:run.delete', input, clicks.take('run.delete', input)),
    ],
  ]),
);
const browserActions = new Set([
  'access',
  'pair',
  'revoke',
  'extension',
  'shareState',
  'show',
  'hide',
  'card',
  'watch',
  'outside',
  'open',
  'tab',
  'new',
  'close',
  'back',
  'forward',
  'reload',
  'end',
  'settings',
  'toggle',
  'profiles',
  'sites',
  'import',
  'remove',
  'exclude',
  'excludeSite',
  'include',
  'files',
  'select',
  'blocked',
  'block',
  'unblock',
  'leave',
]);
const clicked = new Set(['profiles', 'import', 'excludeSite', 'unblock', 'outside']);
contextBridge.exposeInMainWorld('workspaceBrowser', (action: string, payload: unknown) =>
  browserActions.has(action) && (!clicked.has(action) || clicks.take('browser.' + action, payload))
    ? ipcRenderer.invoke('workspace:browser', action, payload)
    : Promise.resolve({ error: 'DENIED' }),
);
contextBridge.exposeInMainWorld('onWorkspaceBrowser', (listener: (news: unknown) => void) => {
  const receive = (_: Electron.IpcRendererEvent, news: unknown) => listener(news);
  ipcRenderer.on('workspace:browser:news', receive);
  return () => {
    ipcRenderer.off('workspace:browser:news', receive);
  };
});

const computerActions = new Set(['state', 'question', 'answer', 'watch', 'front', 'stop', 'permissions', 'settings', 'toggle', 'forget']);
contextBridge.exposeInMainWorld('workspaceComputer', (action: string, payload: unknown) => {
  // The decision about an app counts only from a click on its own button.
  return computerActions.has(action) && (action !== 'answer' || clicks.take('computer.answer', payload))
    ? ipcRenderer.invoke('workspace:computer', action, payload)
    : Promise.resolve({ error: 'DENIED' });
});
contextBridge.exposeInMainWorld('onWorkspaceComputer', (listener: (news: unknown) => void) => {
  const receive = (_: Electron.IpcRendererEvent, news: unknown) => listener(news);
  ipcRenderer.on('workspace:computer:news', receive);
  return () => {
    ipcRenderer.off('workspace:computer:news', receive);
  };
});

const notices = new Map([
  ['show', 'workspace:notice'],
  ['count', 'workspace:waiting'],
]);
contextBridge.exposeInMainWorld('workspaceNotices', (action: string, payload: unknown) => {
  const channel = notices.get(action);
  if (channel) ipcRenderer.send(channel, payload);
});
contextBridge.exposeInMainWorld('onWorkspaceNotices', (listener: (news: unknown) => void) => {
  const receive = (_: Electron.IpcRendererEvent, news: unknown) => listener(news);
  ipcRenderer.on('workspace:notices', receive);
  return () => {
    ipcRenderer.off('workspace:notices', receive);
  };
});

contextBridge.exposeInMainWorld('workspaceGrai', (action: string, bounds?: unknown, target?: unknown) =>
  ['show', 'reload', 'focus', 'hide', 'close'].includes(action)
    ? ipcRenderer.invoke('workspace:grai', action, bounds, target)
    : Promise.resolve({ error: 'DENIED' }),
);
for (const event of ['Pairing', 'Failure', 'Blur']) {
  contextBridge.exposeInMainWorld('onGrai' + event, (listener: (value: string) => void) => {
    const channel = 'workspace:grai:' + event;
    const receive = (_: Electron.IpcRendererEvent, value: string) => listener(value);
    ipcRenderer.on(channel, receive);
    return () => {
      ipcRenderer.off(channel, receive);
    };
  });
}
