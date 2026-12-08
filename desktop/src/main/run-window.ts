import { spawn } from 'node:child_process';
import { developmentRunId } from './development-runs.ts';
import { ToolError } from './run-browser-cdp.ts';

const ACTIONS = new Set(['focus', 'left', 'right', 'maximize', 'list_buttons', 'press_button']);
const MAX_REPLY = 32 * 1024;
let choosing = false;

function buttonLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 100 && value.trim() === value
    && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
}

function buttonList(output: Buffer): string {
  try {
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(output));
    if (data && Object.keys(data).length === 1 && Array.isArray(data.buttons) && data.buttons.length <= 32
        && data.buttons.every(buttonLabel) && new Set(data.buttons).size === data.buttons.length) {
      return JSON.stringify({ buttons: data.buttons });
    }
  } catch { /* The helper's output never appears in an error or log. */ }
  throw new ToolError('unavailable', 'The window chooser returned an invalid list of buttons.');
}

/** Window handles and titles stay in the native chooser. Only an approved list of button labels may come back. */
export async function manageRunWindow(helperPath: string, runId: string, action: unknown,
  signal: AbortSignal, taskLabel?: string, button?: unknown, expiresAtMs = Date.now() + 115_000): Promise<string> {
  if (!developmentRunId(runId) || typeof action !== 'string' || !ACTIONS.has(action)
      || (action === 'press_button' ? !buttonLabel(button) : button !== undefined)) {
    throw new ToolError('invalid_request', 'Choose a supported window action and the exact label when pressing a button.');
  }
  if (signal.aborted || !Number.isSafeInteger(expiresAtMs) || Date.now() >= expiresAtMs) {
    throw new ToolError('cancelled', 'The window request ended.');
  }
  if (process.platform !== 'darwin') throw new ToolError('unavailable', 'Window control requires macOS.');
  if (choosing) throw new ToolError('busy', 'Another task is asking the person to choose a window.');
  const label = typeof taskLabel === 'string' && /^[A-Za-z0-9_./#:-]{1,120}$/.test(taskLabel) ? taskLabel : undefined;
  choosing = true;
  try {
    const { status, output } = await new Promise<{ status: number | null; output: Buffer }>((resolve, reject) => {
      const child = spawn(helperPath, [runId, action, String(process.pid)], { stdio: ['pipe', 'pipe', 'ignore'], signal,
        timeout: Math.max(1, Math.min(115_000, expiresAtMs - Date.now())) });
      // Keep task and button names in private pipes, away from process listings and logs.
      child.stdin.on('error', () => undefined);
      child.stdin.end(JSON.stringify({ taskLabel: label, button, expiresAtMs }));
      const chunks: Buffer[] = [];
      let size = 0;
      child.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size <= MAX_REPLY) chunks.push(chunk);
        else child.kill();
      });
      child.once('error', () => reject(new ToolError(signal.aborted ? 'cancelled' : 'unavailable',
        signal.aborted ? 'The window request ended.' : 'The window chooser could not start.')));
      child.once('close', status => {
        if (size > MAX_REPLY) reject(new ToolError('unavailable', 'The window chooser returned too much data.'));
        else resolve({ status, output: Buffer.concat(chunks) });
      });
    });
    if (signal.aborted || Date.now() >= expiresAtMs) throw new ToolError('cancelled', 'The window request ended.');
    switch (status) {
      case 0:
        if (action === 'list_buttons') return buttonList(output);
        if (output.length) throw new ToolError('unavailable', 'The window chooser returned an unexpected response.');
        return 'The selected window action finished.';
      case 1: throw new ToolError('denied', 'The person declined the window action.');
      case 2: throw new ToolError('not_granted',
        'Allow GateRook window management in macOS System Settings under Privacy & Security, Accessibility, then retry.');
      case 3: throw new ToolError('window_gone', 'The chosen window is no longer available. Choose a window again.');
      case 4: throw new ToolError('unavailable', 'No eligible application windows are available.');
      case 5: throw new ToolError('unavailable', 'The application could not apply the requested window action.');
      case 6: case null: throw new ToolError('cancelled', 'The window request ended.');
      case 8: throw new ToolError('stale_button', 'Choose a unique, visible and enabled button in the selected window.');
      case 9: throw new ToolError('not_granted', 'GateRook cannot inspect controls in this app or window.');
      default: throw new ToolError('unavailable', 'The window chooser could not finish.');
    }
  } finally { choosing = false; }
}
