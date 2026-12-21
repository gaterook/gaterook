import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { rendererMethods } from './renderer-methods.ts';
import { isRunnerButton, RunnerClick } from './runner-click.ts';

const clicks = new RunnerClick();
window.addEventListener('click', (event) => clicks.capture(event), true);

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
        if (isRunnerButton(method) && !clicks.take(method, input))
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
