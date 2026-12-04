// The preload of the hidden transport page (docs/teams.md §10): two functions and nothing else. The page gets main's
// commands and gives back what its connections report; it has no other way to main, to the core, or to a file.
import { contextBridge, ipcRenderer } from 'electron';
import { TRANSPORT_COMMAND, TRANSPORT_REPORT } from '../transport/protocol.ts';

contextBridge.exposeInMainWorld('gwTransport', {
  post: (report: unknown): void => ipcRenderer.send(TRANSPORT_REPORT, report),
  onCommand: (listener: (command: unknown) => void): void => {
    ipcRenderer.on(TRANSPORT_COMMAND, (_event, command: unknown) => listener(command));
  },
});
