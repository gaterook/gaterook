import { contextBridge, ipcRenderer, webUtils } from 'electron';
import methods from '../../../backend/contracts/desktop/v1/methods.json' with { type: 'json' };

contextBridge.exposeInMainWorld(
  'workspace',
  Object.fromEntries([
    [
      'repository.drop',
      ({ file }: { file: File }) => ipcRenderer.invoke('workspace:drop', webUtils.getPathForFile(file)),
    ],
    ...Object.keys(methods)
      .filter((method) => !method.startsWith('private.'))
      .map((method) => [method, (input: object) => ipcRenderer.invoke('workspace:' + method, input)]),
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
