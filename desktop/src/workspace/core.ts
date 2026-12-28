import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, lstatSync } from 'node:fs';
import type { Writable } from 'node:stream';
import { join } from 'node:path';
import methods from '../../../backend/contracts/desktop/v1/methods.json' with { type: 'json' };

const max = 1 << 20;
function frame(data: object) {
  const bytes = Buffer.from(JSON.stringify(data));
  if (bytes.length > max) throw new Error('LIMIT');
  const out = Buffer.alloc(4 + bytes.length);
  out.writeUInt32BE(bytes.length);
  bytes.copy(out, 4);
  return out;
}
interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timeout: NodeJS.Timeout;
}
export class Core {
  private readonly key = randomBytes(32);
  private readonly pending = new Map<string, Pending>();
  private seq = 0;
  private inbound = 0;
  private buffer: Buffer = Buffer.alloc(0);
  private child?: ChildProcess;
  private profile = '';
  private closed = false;
  private stopped = Promise.resolve();
  private mac(side: string, n: number, bytes: Buffer) {
    return createHmac('sha256', this.key)
      .update('1|' + this.profile + '|' + side + '|' + n + '|')
      .update(bytes)
      .digest();
  }
  async start(dir: string, home: string, storage: Buffer, profile: string) {
    const exe = join(dir, process.platform === 'win32' ? 'gaterook-core.exe' : 'gaterook-core');
    const hash = createHash('sha256').update(readFileSync(exe)).digest('hex');
    if (!lstatSync(exe).isFile() || hash !== readFileSync(join(dir, 'core.sha256'), 'utf8').trim())
      throw new Error('INTEGRITY');
    this.profile = profile;
    const challenge = randomUUID();
    const ready = this.awaitReply('workspace.ready', 15000);
    const child = (this.child = spawn(exe, [], {
      cwd: home,
      stdio: ['pipe', 'pipe', 'ignore', 'pipe'],
      windowsHide: true,
      env: {
        HOME: process.env['HOME'],
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin',
        LANG: 'en_US.UTF-8',
        ...(process.platform === 'win32'
          ? { SystemRoot: process.env['SystemRoot'], USERPROFILE: process.env['USERPROFILE'] }
          : {}),
      },
    }));
    child.once('exit', () => this.stop());
    child.once('error', () => this.stop());
    child.stdin!.on('error', () => this.stop());
    const pipe = child.stdio[3] as Writable;
    pipe.on('error', () => this.stop());
    child.stdout!.on('data', (chunk: Buffer) => {
      try {
        this.read(chunk);
      } catch {
        this.stop();
      }
    });
    pipe.end(
      frame({
        version: 1,
        challenge,
        profile,
        home,
        storage: storage.toString('base64'),
        session: this.key.toString('base64'),
      }),
    );
    const hello = (await ready) as { challenge: string; version: number; profile: string };
    if (hello.challenge !== challenge || hello.version !== 1 || hello.profile !== profile) {
      this.stop();
      throw new Error('INCOMPATIBLE');
    }
  }
  private read(chunk: Buffer) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const n = this.buffer.readUInt32BE();
      if (!n || n > max) throw new Error('INVALID_INPUT');
      if (this.buffer.length < n + 4) return;
      const packet = JSON.parse(this.buffer.subarray(4, n + 4).toString());
      this.buffer = this.buffer.subarray(n + 4);
      const bytes = Buffer.from(packet.data, 'base64');
      if (!timingSafeEqual(this.mac('core', ++this.inbound, bytes), Buffer.from(packet.mac, 'base64')))
        throw new Error('INTEGRITY');
      const reply = JSON.parse(bytes.toString());
      const p = this.pending.get(reply.id);
      if (!p) continue;
      this.pending.delete(reply.id);
      clearTimeout(p.timeout);
      if (typeof reply.error === 'string') p.reject(new Error(reply.error));
      else p.resolve(reply.result);
    }
  }
  private awaitReply(id: string, ms: number) {
    return new Promise<unknown>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        if (id === 'workspace.ready') this.stop();
        else if (!this.closed)
          this.write({ id: randomUUID(), method: 'cancel', input: { id }, deadline: Date.now() + 1000 });
        reject(new Error('OUTCOME_UNKNOWN'));
      }, ms);
      this.pending.set(id, { resolve, reject, timeout });
    });
  }
  private write(request: object) {
    const bytes = Buffer.from(JSON.stringify(request));
    const packet = frame({
      data: bytes.toString('base64'),
      mac: this.mac('main', this.seq + 1, bytes).toString('base64'),
    });
    this.seq++;
    this.child!.stdin!.write(packet);
  }
  call(method: keyof typeof methods, input: object, signal?: AbortSignal) {
    if (signal?.aborted) throw new Error('CANCELLED');
    // The core works on a few requests at once and lets the others wait, so this only stops a page that
    // asks without an end. Leave room for the review and the request for a merge even then.
    const review = method === 'review.diff' || method === 'review.commit' || method === 'run.merge';
    if (this.closed || this.pending.size >= (review ? 104 : 100))
      throw new Error(this.closed ? 'UNAVAILABLE' : 'BUSY');
    const id = randomUUID();
    const ms =
      method === 'private.migration.transfer'
        ? 235000
        : method === 'private.services.console'
          ? 90000
          : method === 'agent.connect'
            ? 215000 // Three minutes for sign-in and a fresh account check under load.
            : method === 'private.integration.signin'
              ? 200000
              : method === 'issue.draft' || method === 'assist.file'
                ? 130000 // Two minutes for the app to answer and the time to start it.
                : method === 'run.checkouts.set'
                  ? 120000 // One worktree after the other, and each can have a large repository.
                  : method === 'pull.create'
                    ? 200000 // Git has two and a half minutes to push the branch.
                    : 45000;
    this.write({
      id,
      method,
      input,
      deadline: Date.now() + ms,
      operation: methods[method] === 'write' ? randomUUID() : undefined,
    });
    const reply = this.awaitReply(id, ms);
    if (!signal) return reply;
    // Cancellation uses only this authenticated channel's request ID. Keep
    // listening for the original result so a late cancel cannot hide success.
    const abort = () => {
      const pending = this.pending.get(id);
      if (!pending || this.closed) return;
      clearTimeout(pending.timeout);
      pending.timeout = setTimeout(() => {
        if (this.pending.delete(id)) pending.reject(new Error('OUTCOME_UNKNOWN'));
      }, 5000);
      this.write({ id: randomUUID(), method: 'cancel', input: { id }, deadline: Date.now() + 1000 });
    };
    signal.addEventListener('abort', abort, { once: true });
    return reply.finally(() => signal.removeEventListener('abort', abort));
  }
  stop() {
    if (this.closed) return this.stopped;
    this.closed = true;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timeout);
      p.reject(new Error(id === 'workspace.ready' ? 'UNAVAILABLE' : 'OUTCOME_UNKNOWN'));
    }
    this.pending.clear();
    this.key.fill(0);
    this.child?.stdin?.end();
    const proc = this.child;
    if (proc && proc.exitCode === null && proc.signalCode === null && proc.pid) {
      this.stopped = new Promise<void>((resolve) => {
        const timeout = setTimeout(() => proc.kill(), 5000);
        timeout.unref();
        proc.once('exit', () => {
          clearTimeout(timeout);
          resolve();
        });
      });
    }
    return this.stopped;
  }
}
