// The preload of every page of a task run's browser (docs/coding-agents.md §6.8, "Sign-ins from your browser"). Before
// the page's own scripts run, it asks main once for the Local Storage imported for the page's origin and puts it in.
// Main answers only for a tab's own main frame, on an imported site the run may use, with that origin's entries alone
// (run-browser.ts). The script exposes nothing to the page, and gets nothing else from main.
import { ipcRenderer } from 'electron';
import { IPC } from '../shared/contract.ts';

try {
  const entries: unknown = ipcRenderer.sendSync(IPC.runStorageSeed);
  if (Array.isArray(entries)) {
    for (const pair of entries as unknown[]) {
      if (!Array.isArray(pair) || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') continue;
      try {
        window.localStorage.setItem(pair[0], pair[1]);
      } catch {
        // Past the page's quota: what the session already has of the origin takes room too.
      }
    }
  }
} catch {
  // A page without Local Storage: nothing to put in.
}
