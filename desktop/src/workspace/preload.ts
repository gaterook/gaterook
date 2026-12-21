import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { rendererMethods } from './renderer-methods.ts';
import { isRunnerButton, RunnerClick } from './runner-click.ts';

const clicks = new RunnerClick();
window.addEventListener('click', (event) => clicks.capture(event), true);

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
      ({ file }: { file: File }) => ipcRenderer.invoke('workspace:drop', webUtils.getPathForFile(file)),
    ],
    ...rendererMethods.map((method) => [
      method,
      (input: object) => {
        const browserLogin = method === 'integration.begin' && input && Object.hasOwn(input, 'method');
        if (
          (isRunnerButton(method) || browserLogin || method === 'integration.result') &&
          !clicks.take(method, input)
        )
          return Promise.resolve({ error: 'DENIED' });
        return ipcRenderer.invoke('workspace:' + method, input);
      },
    ]),
  ]),
);
const browserActions = new Set([
  'access',
  'pair',
  'apps',
  'allow',
  'decline',
  'revoke',
  'permissions',
  'extension',
  'shareState',
  'show',
  'hide',
  'status',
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
  'computer',
  'select',
]);
contextBridge.exposeInMainWorld('workspaceBrowser', (action: string, payload: unknown) =>
  browserActions.has(action) && (action !== 'excludeSite' || clicks.take('browser.excludeSite', payload))
    ? ipcRenderer.invoke('workspace:browser', action, payload)
    : Promise.resolve({ error: 'DENIED' }),
);

contextBridge.exposeInMainWorld('workspaceGrai', (action: string, bounds?: unknown) =>
  ['show', 'reload', 'focus', 'hide', 'close'].includes(action)
    ? ipcRenderer.invoke('workspace:grai', action, bounds)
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
