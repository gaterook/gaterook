import { spawn } from 'node:child_process';
import { ToolError } from './run-browser-cdp.ts';

const ACTIONS = new Set(['focus', 'left', 'right', 'maximize', 'list_buttons', 'press_button']);
const MAX_REPLY = 32 * 1024;
const MAX_SCREENSHOT = 1024 * 1024;
// The workspace channel wraps base64 JPEG in a second base64 envelope with a 1 MiB frame limit.
const MAX_WORKSPACE_SCREENSHOT = 512 * 1024;
const windowTokenPattern = /^[0-9a-f]{64}$/;
let inFlight = false;

/** The id under which a run's windows and apps are approved, or null. */
export function developmentRunId(id: unknown): string | null {
  return typeof id === 'string' && /^dr_[a-z0-9]{12}$/.test(id) ? id : null;
}

// Deliberately separate from the legacy, unpinned window tools.
type Point = { x: number; y: number };
export type WindowInput =
  | ({ action: 'mouse_move' | 'click' | 'double_click' } & Point)
  | ({ action: 'scroll'; delta: number } & Point)
  | ({ action: 'drag'; endX: number; endY: number } & Point)
  | { action: 'type_text'; text: string };

export function isWindowInput(args: Record<string, unknown>): args is WindowInput {
  const size = Object.keys(args).length;
  const { action, x, y, endX, endY, delta, text } = args;
  if (action === 'type_text') {
    return size === 2 && typeof text === 'string' && !!text && Buffer.byteLength(text) <= 512
      && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(text);
  }
  const coordinate = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 999;
  if (!coordinate(x) || !coordinate(y)) return false;
  if (action === 'drag') return size === 5 && coordinate(endX) && coordinate(endY) && (endX !== x || endY !== y);
  if (action === 'scroll') {
    return size === 4 && typeof delta === 'number' && Number.isInteger(delta) && delta !== 0 && Math.abs(delta) <= 10;
  }
  return size === 3 && (action === 'mouse_move' || action === 'click' || action === 'double_click');
}

type InputReview = { data: Record<string, unknown>; authorize: () => Promise<void> };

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

/** Only the native chooser can bind an opaque token to a window for this app and run. */
export async function selectRunWindow(helperPath: string, instance: string, runId: string,
  signal: AbortSignal, expiresAtMs: number): Promise<string> {
  const output = await request(helperPath, instance, runId, 'select_window', signal, expiresAtMs);
  const token = output.toString('utf8');
  if (!windowTokenPattern.test(token)) throw new ToolError('unavailable', 'The window selection could not be verified.');
  return token;
}

/** Window handles and titles stay in the native helper. */
export async function manageRunWindow(helperPath: string, instance: string, runId: string, action: unknown,
  signal: AbortSignal, taskLabel?: string, button?: unknown, expiresAtMs = Date.now() + 115_000, windowToken?: string): Promise<string> {
  validateWindowAction(action, button);
  const output = await request(helperPath, instance, runId, action, signal, expiresAtMs, taskLabel, button, windowToken);
  if (action === 'list_buttons') return buttonList(output);
  if (output.length) throw new ToolError('unavailable', 'The window helper returned an unexpected response.');
  return 'The selected window action finished.';
}

/** Only Computer Use can request pixels. The regular window actions never accept a screenshot. */
export async function captureRunScreen(helperPath: string, instance: string, runId: string, signal: AbortSignal, expiresAtMs: number,
  taskLabel?: string, windowToken?: string): Promise<string> {
  const jpeg = await request(helperPath, instance, runId, 'screenshot', signal, expiresAtMs, taskLabel, undefined, windowToken);
  if (jpeg.length < 6 || jpeg.readUInt16BE(0) !== 0xffd8 || jpeg[2] !== 0xff || jpeg.readUInt16BE(jpeg.length - 2) !== 0xffd9) {
    throw new ToolError('unavailable', 'The app window could not be captured.');
  }
  return jpeg.toString('base64');
}

/** Input requires both a native review and a fresh, single-use approval from the same turn. */
export async function sendWindowInput(helperPath: string, instance: string, runId: string, windowToken: string,
  command: WindowInput, signal: AbortSignal, expiresAtMs: number, authorize: () => Promise<void>): Promise<void> {
  if (typeof windowToken !== 'string' || !isWindowInput(command)) {
    throw new ToolError('invalid_request', 'A selected window and valid input are required.');
  }
  const { action, ...data } = command;
  await request(helperPath, instance, runId, action, signal, expiresAtMs, undefined, undefined, windowToken,
    { data, authorize });
}

async function request(helperPath: string, instance: string, runId: string, action: string, signal: AbortSignal, expiresAtMs: number,
  taskLabel?: string, button?: unknown, windowToken?: string, review?: InputReview): Promise<Buffer> {
  if (!developmentRunId(runId) || typeof instance !== 'string' || !windowTokenPattern.test(instance)
      || (windowToken !== undefined && (typeof windowToken !== 'string' || !windowTokenPattern.test(windowToken)))) {
    throw new ToolError('invalid_request', 'A task and an approved app are required.');
  }
  if (signal.aborted || !Number.isSafeInteger(expiresAtMs) || Date.now() >= expiresAtMs) {
    throw new ToolError('cancelled', 'The window request ended.');
  }
  if (process.platform !== 'darwin') throw new ToolError('unavailable', 'Window control requires macOS.');
  if (inFlight) throw new ToolError('busy', 'Another task is working with a window.');
  const limit = action === 'screenshot' ? (windowToken ? MAX_WORKSPACE_SCREENSHOT : MAX_SCREENSHOT) : MAX_REPLY;
  const label = typeof taskLabel === 'string' && /^[A-Za-z0-9_./#:-]{1,120}$/.test(taskLabel) ? taskLabel : undefined;
  inFlight = true;
  try {
    const { status, output } = await new Promise<{ status: number | null; output: Buffer }>((resolve, reject) => {
      const child = spawn(helperPath, [runId, action, String(process.pid)], { stdio: ['pipe', 'pipe', 'ignore'], signal,
        timeout: Math.max(1, Math.min(115_000, expiresAtMs - Date.now())) });
      // Keep task and button names in private pipes, away from process listings and logs.
      child.stdin.on('error', () => undefined);
      const body = JSON.stringify({ instance, taskLabel: label, button, expiresAtMs, windowToken, input: review?.data });
      if (review) child.stdin.write(body + '\n');
      else child.stdin.end(body);
      const chunks: Buffer[] = [];
      let size = 0;
      let released = false;
      child.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (review) {
          // Only the native prompt can ask for release. No data from the window
          // can travel back on this channel, even on an error.
          if (size !== 1 || chunk[0] !== 0x3f) { child.kill(); return; }
          void review.authorize().then(() => {
            if (signal.aborted || Date.now() >= expiresAtMs || child.killed || child.exitCode !== null) {
              child.kill();
              return;
            }
            released = true;
            child.stdin.end(Buffer.from([1]));
          }).catch(() => child.kill());
          return;
        }
        if (size <= limit) chunks.push(chunk);
        else child.kill();
      });
      child.once('error', () => reject(new ToolError(signal.aborted ? 'cancelled' : 'unavailable',
        signal.aborted ? 'The window request ended.' : 'The window helper could not start.')));
      child.once('close', status => {
        if (review && status === 0 && (!released || size !== 1)) {
          reject(new ToolError('unavailable', 'The input review was not completed.'));
        } else if (size > limit) reject(new ToolError('unavailable', 'The window helper returned too much data.'));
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
