import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { rendererMethods } from './renderer-methods.ts';

contextBridge.exposeInMainWorld(
  'workspace',
  Object.fromEntries([
    [
      'repository.drop',
      ({ file }: { file: File }) => ipcRenderer.invoke('workspace:drop', webUtils.getPathForFile(file)),
    ],
    ...rendererMethods.map((method) => [
      method,
      (input: object) => ipcRenderer.invoke('workspace:' + method, input),
    ]),
  ]),
);
const browserActions = new Set([
  'access',
  'pair',
  'apps',
  'allow',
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
  'include',
  'files',
  'computer',
  'select',
]);
contextBridge.exposeInMainWorld('workspaceBrowser', (action: string, payload: unknown) =>
  browserActions.has(action)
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
