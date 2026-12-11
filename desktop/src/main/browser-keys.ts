// The key of a Chromium browser's cookies on this computer, for a cookie import the person started
// (browser-cookies.ts). The key stays in main's memory for the one import; no command line carries it.
//   macOS    the browser's Safe Storage password from the login keychain, through the helper gaterook-browser-key
//            (browser-key-macos.swift): macOS asks the person, and an "Always Allow" trusts that helper only
//   Windows  the DPAPI-protected key of the browser's `Local State`, unprotected for the signed-in Windows user
//   Linux    Chromium's fixed `v10` key, and the `v11` password from the Secret Service when one keeps it
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import {
  cbcKey, chromiumBrowser, CookieReadError, linuxV10, windowsProtectedKey, type ChromiumKeys, type CookieSource,
} from './browser-cookies.ts';

const LIMIT = 4096;

/** Runs a program with `input` on its standard input; its standard output, at most 4 KiB. */
export function runProgram(file: string, args: readonly string[], input: string, timeoutMs: number): Promise<{ code: number | null; out: Buffer }> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, [...args], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    } catch {
      resolve({ code: null, out: Buffer.alloc(0) });
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (code: number | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const out = Buffer.concat(chunks);
      for (const c of chunks) c.fill(0);
      resolve({ code, out });
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(null);
    }, timeoutMs);
    child.on('error', () => finish(null));
    child.stdin.on('error', () => undefined);
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > LIMIT) {
        chunk.fill(0);
        child.kill();
        finish(null);
      } else {
        chunks.push(chunk);
      }
    });
    child.on('close', (code) => finish(code));
    child.stdin.end(input);
  });
}

export interface KeyOptions {
  readonly platform: NodeJS.Platform;
  /** The macOS helper, or null where there is none. */
  readonly helper: string | null;
  readonly run?: typeof runProgram;
}

/** The keys that open `source`'s cookie values. Throws a CookieReadError whose message the person can act on. */
export async function browserKeys(source: CookieSource, o: KeyOptions): Promise<ChromiumKeys> {
  const browser = chromiumBrowser(source.kind);
  if (!browser) return {};
  const run = o.run ?? runProgram;
  if (o.platform === 'darwin') {
    if (!o.helper) throw new CookieReadError('This copy of GateRook can\'t read browser keys.');
    // The person may take a while to answer macOS's question.
    const { code, out } = await run(o.helper, [], JSON.stringify({ service: browser.keychain }), 180_000);
    let reply: { ok?: unknown; password?: unknown; error?: unknown } = {};
    try {
      reply = code === 0 ? JSON.parse(out.toString('utf8')) as typeof reply : {};
    } catch {
      // Below: an answer GateRook doesn't know.
    } finally {
      out.fill(0);
    }
    if (reply.ok === true && typeof reply.password === 'string' && reply.password) return { v10: cbcKey(reply.password, 1003) };
    if (reply.error === 'missing') {
      throw new CookieReadError(`Your keychain has no key of ${source.browser}. Open ${source.browser} once, then try again.`);
    }
    if (reply.error === 'denied' || reply.error === 'cancelled') {
      throw new CookieReadError(`macOS didn't let GateRook read the key of ${source.browser}. Try again and choose Allow.`);
    }
    throw new CookieReadError(`GateRook couldn't read the key of ${source.browser}.`);
  }
  if (o.platform === 'win32') {
    const blob = windowsProtectedKey(source);
    if (!blob) throw new CookieReadError(`${source.browser} keeps no cookie key GateRook can read.`);
    const shell = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    // The script is fixed; the protected key arrives on standard input, the key leaves on standard output.
    const script = '$ErrorActionPreference="Stop";Add-Type -AssemblyName System.Security;'
      + '$b=[Convert]::FromBase64String([Console]::In.ReadLine());'
      + '$k=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);'
      + '[Console]::Out.Write([Convert]::ToBase64String($k))';
    const { code, out } = await run(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      `${blob.toString('base64')}\n`, 30_000);
    const key = code === 0 ? Buffer.from(out.toString('utf8').trim(), 'base64') : Buffer.alloc(0);
    out.fill(0);
    if (key.length !== 32) throw new CookieReadError(`Windows didn't open the cookie key of ${source.browser}.`);
    return { v10: { alg: 'gcm', key }, v11: { alg: 'gcm', key } };
  }
  const keys: ChromiumKeys = { v10: linuxV10() };
  const { code, out } = await run('secret-tool', ['lookup', 'application', browser.secret], '', 30_000);
  const password = code === 0 ? out.toString('utf8').trim() : '';
  out.fill(0);
  if (password) keys.v11 = cbcKey(password, 1);
  return keys;
}
