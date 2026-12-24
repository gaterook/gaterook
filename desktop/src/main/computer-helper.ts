// The native helper that sees and uses the windows of other apps. Only this process talks to it, over private pipes.
import { spawn, type ChildProcess } from 'node:child_process';

export interface HelperReply {
  readonly [name: string]: unknown;
  readonly picture?: Buffer;
}
export interface HelperEvent extends HelperReply {
  readonly event: string;
  readonly window: number;
}

/** Why the helper did not do something. The message is written for the agent. */
export class HelperRefusal extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** One message of the helper, with its picture if it has one. */
type Message = Record<string, unknown> & { picture?: Buffer };

const MAX_LINE = 1 << 20;
const MAX_PICTURE = 2 << 20;
/** The exit code of the helper on a macOS that is too old for it. */
const OLD_SYSTEM = 5;

/** Reads lines of JSON. A line that names a size is followed by a picture of that many bytes. */
export class MessageReader {
  private rest: Buffer = Buffer.alloc(0);
  private waiting?: Message;
  private readonly deliver: (message: Message) => void;
  constructor(deliver: (message: Message) => void) {
    this.deliver = deliver;
  }

  /** Throws when the other side does not keep to the format. */
  read(chunk: Buffer): void {
    this.rest = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    for (;;) {
      if (this.waiting) {
        const size = this.waiting['bytes'] as number;
        if (this.rest.length < size) return;
        const message = this.waiting;
        this.waiting = undefined;
        message.picture = Buffer.from(this.rest.subarray(0, size));
        this.rest = this.rest.subarray(size);
        this.deliver(message);
        continue;
      }
      const end = this.rest.indexOf(10);
      if (end < 0) {
        if (this.rest.length > MAX_LINE) throw new Error('INVALID');
        return;
      }
      const message = JSON.parse(this.rest.subarray(0, end).toString()) as Message;
      this.rest = this.rest.subarray(end + 1);
      if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('INVALID');
      const size = message['bytes'];
      if (size === undefined) {
        this.deliver(message);
        continue;
      }
      if (typeof size !== 'number' || !Number.isInteger(size) || size < 1 || size > MAX_PICTURE) throw new Error('INVALID');
      this.waiting = message;
    }
  }
}

interface Pending {
  resolve: (reply: HelperReply) => void;
  reject: (error: Error) => void;
}

/** Starts the helper when it is needed. One that ended is started again with the next request. */
export class ComputerHelper {
  private readonly path: string;
  private readonly hear: (event: HelperEvent) => void;
  private child?: ChildProcess;
  private pending = new Map<number, Pending>();
  private last = 0;

  constructor(path: string, hear: (event: HelperEvent) => void) {
    this.path = path;
    this.hear = hear;
  }

  private start(): ChildProcess {
    if (this.child) return this.child;
    const child = spawn(this.path, ['--serve', String(process.pid)], { stdio: ['pipe', 'pipe', 'ignore'] });
    const own = new Map<number, Pending>();
    this.child = child;
    this.pending = own;
    const ended = (code?: unknown) => {
      if (this.child === child) {
        this.child = undefined;
        this.hear({ event: 'ended', window: 0 });
      }
      child.kill();
      const lost =
        code === OLD_SYSTEM
          ? new HelperRefusal('unsupported', 'The use of apps needs macOS 14 or later. Nothing was done.')
          : new HelperRefusal('ended', 'GateRook could not finish this action. Take a new screenshot before you repeat it.');
      for (const { reject } of own.values()) reject(lost);
      own.clear();
    };
    const reader = new MessageReader((message) => {
      if (this.child !== child) return;
      if (typeof message['event'] === 'string') return this.hear(message as unknown as HelperEvent);
      const id = message['id'] as number;
      const waiting = own.get(id);
      own.delete(id);
      if (typeof message['error'] !== 'string') return waiting?.resolve(message);
      waiting?.reject(new HelperRefusal(message['error'], String(message['words'] ?? '')));
    });
    child.stdout!.on('data', (chunk: Buffer) => {
      try {
        reader.read(chunk);
      } catch {
        ended();
      }
    });
    child.stdin!.on('error', () => ended());
    child.once('error', () => ended());
    child.once('exit', ended);
    return child;
  }

  /** Carries out one operation. An aborted one ends between two of its steps. */
  call(op: string, fields: object = {}, signal?: AbortSignal): Promise<HelperReply> {
    const cancelled = () => new HelperRefusal('cancelled', String(signal?.reason ?? 'The action was cancelled.'));
    if (signal?.aborted) return Promise.reject(cancelled());
    const child = this.start();
    const own = this.pending;
    const id = ++this.last;
    const send = (message: object) => child.stdin!.write(JSON.stringify(message) + '\n');
    return new Promise<HelperReply>((resolve, reject) => {
      const abort = () => {
        if (!own.delete(id)) return;
        if (this.child === child) send({ id: ++this.last, op: 'cancel', target: id });
        reject(cancelled());
      };
      const settle =
        <T>(done: (value: T) => void) =>
        (value: T) => {
          signal?.removeEventListener('abort', abort);
          done(value);
        };
      own.set(id, { resolve: settle(resolve), reject: settle(reject) });
      signal?.addEventListener('abort', abort, { once: true });
      send({ ...fields, id, op });
    });
  }

  get running(): boolean {
    return !!this.child;
  }

  /** The helper ends with its input. Before that it lets go of a button and puts back what it has set in other apps. */
  stop(): void {
    const { child } = this;
    this.child = undefined;
    child?.stdin?.end();
    setTimeout(() => child?.kill(), 1000).unref();
  }
}
