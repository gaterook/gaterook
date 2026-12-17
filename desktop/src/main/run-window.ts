import { spawn } from 'node:child_process';
import { developmentRunId } from './development-runs.ts';
import { ToolError } from './run-browser-cdp.ts';

const ACTIONS = new Set(['focus', 'left', 'right', 'maximize', 'list_buttons', 'press_button']);
const MAX_REPLY = 32 * 1024;
const MAX_SCREENSHOT = 1024 * 1024;
let inFlight = false;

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
  throw new ToolError('unavailable', 'The window helper returned an invalid list of buttons.');
}

function validateWindowAction(action: unknown, button: unknown): asserts action is string {
  if (typeof action !== 'string' || !ACTIONS.has(action)
      || (action === 'press_button' ? !buttonLabel(button) : button !== undefined)) {
    throw new ToolError('invalid_request', 'Choose a supported window action and the exact label when pressing a button.');
  }
}

const descriptions: Record<string, string> = {
  screenshot: 'Take a screenshot', list_buttons: 'Read visible button names', focus: 'Bring the window to the front',
  left: 'Move the window to the left half of the screen', right: 'Move the window to the right half of the screen',
  maximize: 'Maximize the window',
};

/** An app hint is never an authority. Only main can select the instance passed to the native helper. */
export function windowAction(args: Record<string, unknown>) {
  const { action, button, app } = args;
  if (action !== 'screenshot') validateWindowAction(action, button);
  if (Object.keys(args).some(key => key !== 'action' && key !== 'app' && !(key === 'button' && action === 'press_button'))
      || (app !== undefined && (!buttonLabel(app) || /[\\/]|^\d+$|^\.\.?$/u.test(app)))) {
    throw new ToolError('invalid_request', 'Choose an exact app name or bundle identifier.');
  }
  const description = action === 'press_button' ? `Press “${button}”` : descriptions[action]!;
  return { action, button, app, description };
}

/** Window handles and titles stay in the native helper. */
export async function manageRunWindow(helperPath: string, instance: string, runId: string, action: unknown,
  signal: AbortSignal, taskLabel?: string, button?: unknown, expiresAtMs = Date.now() + 115_000): Promise<string> {
  validateWindowAction(action, button);
  const output = await request(helperPath, instance, runId, action, signal, expiresAtMs, taskLabel, button);
  if (action === 'list_buttons') return buttonList(output);
  if (output.length) throw new ToolError('unavailable', 'The window helper returned an unexpected response.');
  return 'The selected window action finished.';
}

/** Only Computer Use can request pixels. The regular window actions never accept a screenshot. */
export async function captureRunScreen(helperPath: string, instance: string, runId: string, signal: AbortSignal, expiresAtMs: number,
  taskLabel?: string): Promise<string> {
  const jpeg = await request(helperPath, instance, runId, 'screenshot', signal, expiresAtMs, taskLabel);
  if (jpeg.length < 6 || jpeg.readUInt16BE(0) !== 0xffd8 || jpeg[2] !== 0xff || jpeg.readUInt16BE(jpeg.length - 2) !== 0xffd9) {
    throw new ToolError('unavailable', 'The app window could not be captured.');
  }
  return jpeg.toString('base64');
}

async function request(helperPath: string, instance: string, runId: string, action: string, signal: AbortSignal, expiresAtMs: number,
  taskLabel?: string, button?: unknown): Promise<Buffer> {
  if (!developmentRunId(runId) || typeof instance !== 'string' || !/^[0-9a-f]{64}$/.test(instance)) {
    throw new ToolError('invalid_request', 'A task and an approved app are required.');
  }
  if (signal.aborted || !Number.isSafeInteger(expiresAtMs) || Date.now() >= expiresAtMs) {
    throw new ToolError('cancelled', 'The window request ended.');
  }
  if (process.platform !== 'darwin') throw new ToolError('unavailable', 'Window control requires macOS.');
  if (inFlight) throw new ToolError('busy', 'Another task is working with a window.');
  const limit = action === 'screenshot' ? MAX_SCREENSHOT : MAX_REPLY;
  const label = typeof taskLabel === 'string' && /^[A-Za-z0-9_./#:-]{1,120}$/.test(taskLabel) ? taskLabel : undefined;
  inFlight = true;
  try {
    const { status, output } = await new Promise<{ status: number | null; output: Buffer }>((resolve, reject) => {
      const child = spawn(helperPath, [runId, action, String(process.pid)], { stdio: ['pipe', 'pipe', 'ignore'], signal,
        timeout: Math.max(1, Math.min(115_000, expiresAtMs - Date.now())) });
      // Keep task and button names in private pipes, away from process listings and logs.
      child.stdin.on('error', () => undefined);
      child.stdin.end(JSON.stringify({ instance, taskLabel: label, button, expiresAtMs }));
      const chunks: Buffer[] = [];
      let size = 0;
      child.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size <= limit) chunks.push(chunk);
        else child.kill();
      });
      child.once('error', () => reject(new ToolError(signal.aborted ? 'cancelled' : 'unavailable',
        signal.aborted ? 'The window request ended.' : 'The window helper could not start.')));
      child.once('close', status => {
        if (size > limit) reject(new ToolError('unavailable', 'The window helper returned too much data.'));
        else resolve({ status, output: Buffer.concat(chunks) });
      });
    });
    if (signal.aborted || Date.now() >= expiresAtMs) throw new ToolError('cancelled', 'The window request ended.');
    switch (status) {
      case 0: return output;
      case 1: throw new ToolError('denied', action === 'screenshot'
        ? 'The person declined to share a screenshot.' : 'The person declined the window action.');
      case 2: throw new ToolError('not_granted', action === 'screenshot'
        ? 'Review Screen Recording in GateRook Settings under General, Computer Use, then retry.'
        : 'Allow GateRook window management in macOS System Settings under Privacy & Security, then retry.');
      case 3: throw new ToolError('window_gone', 'The approved app window is no longer available.');
      case 4: throw new ToolError('unavailable', 'No eligible application windows are available.');
      case 5: throw new ToolError('unavailable', action === 'screenshot'
        ? 'Screen capture failed. Check Screen Recording access and reopen GateRook if macOS requests it.'
        : 'The application could not apply the requested window action.');
      case 6: case null: throw new ToolError('cancelled', 'The window request ended.');
      case 8: throw new ToolError('stale_button', 'Choose a unique, visible and enabled button in the selected window.');
      case 9: throw new ToolError('not_granted', 'GateRook cannot inspect controls in this app or window.');
      default: throw new ToolError('unavailable', 'The window helper could not finish.');
    }
  } finally { inFlight = false; }
}
