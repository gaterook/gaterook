#!/usr/bin/env node
// gw-bridge.mjs: the stdio bridge inside GateRook's Claude Desktop extensions (ARCHITECTURE.md §7.2, report 03
// §7.4). Claude Desktop runs it with its own Node (>= 18); it has no dependencies and holds no secret.
//
//   node gw-bridge.mjs stdio --endpoint dev --grant gr_… [--client claude-desktop]
//
// Each line on stdin is a JSON-RPC message; it is POSTed to the endpoint URL the broker names, with a 15-minute token
// the broker gets for the grant from GateRook, and after a legacy initialize with what that client declared in it
// (X-Gateway-Bridge-Client). The answer goes to stdout as one line. On 401 the bridge asks for a new token once and
// sends again. It never exits on an error, so Claude doesn't mark the server as failed; it answers the request with
// a JSON-RPC error saying what to do. Logs go to stderr, never a token.
//
// What the bridge holds is bounded, whatever the client or the endpoint sends: a line of stdin is read up to 1 MiB
// (the most the core takes; a longer one is answered with an error when the part that was read says its id, else
// dropped and logged), at most 64 messages are in flight (stdin is paused meanwhile), and an answer is read up to
// 64 MiB (a larger one is answered with an error for its request).
//
// One client needs the bridge to end: Claude Desktop's agent mode, which serves its Code and Cowork sessions, lists
// the tools once per connection and ignores notifications/tools/list_changed. It connects again, and lists again,
// when a session next needs the server after the process has ended. So once that client's list no longer matches the
// endpoint's, the bridge ends as soon as no request is in flight. After a 2025 initialize the bridge hears of a change
// on the endpoint's GET stream. A 2026-07-28 client has no initialize and no GET stream: it names itself in each
// request's _meta, and hears of changes only through a subscriptions/listen of its own. For agent mode, which opens
// none, the bridge opens one itself, and passes nothing of it on.
//
// Environment: GW_BROKER (the broker's run/broker.json, or its socket or pipe), GW_HOME (the gateway home, default
// ~/.gaterook), GW_CLIENT (claude-desktop when absent).

import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Maven and staging replace this token; running the source uses the synchronized workspace manifest.
const BUILD_VERSION = '@project.version@';
const VERSION = BUILD_VERSION.startsWith('@')
  ? JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version
  : BUILD_VERSION;
const MAX_ANSWER = 64 * 1024 * 1024;
/**
 * The most of one message of the client, in bytes: the most the core takes as a request, so a longer one would be
 * refused there anyway. The Java bridge has the same limit (StdioBridge.MAX_LINE).
 */
export const MAX_LINE = 1024 * 1024;
/** The messages in flight at once: while there are as many, stdin isn't read (StdioBridge.MAX_IN_FLIGHT). */
export const MAX_IN_FLIGHT = 64;
const BROKER_WAIT_MS = 60_000;
const REQUEST_WAIT_MS = 120_000;
const INSTANCE_HEADER = 'x-gateway-bridge-instance';
const CLIENT_HEADER = 'X-Gateway-Bridge-Client';
const MAX_CLIENT_HEADER = 4096;
const NOT_RUNNING = 'GateRook is not running. Open GateRook, then try again.';
/** How long after a tool-list notification the bridge waits for the client to list again before it compares. */
const LIST_CHECK_MS = 2_000;
/** The clientInfo name of Claude Desktop's agent mode: local-agent-mode-<extension display name>. */
const KEEPS_FIRST_LIST = /^local-agent-mode-/;
/** How a 2026-07-28 request declares its revision, its client's capabilities and its client, in params._meta. */
const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
const META_CLIENT = 'io.modelcontextprotocol/clientInfo';
/** The id of the bridge's own subscriptions/listen, which tells it when the endpoint's tool list changed. */
const LISTEN_ID = 'gw-bridge-listen';
/** How long the bridge waits before it opens a notification stream again; it doubles up to 30 s while none opens. */
const RECONNECT_MS = 1_000;

const log = (...a) => process.stderr.write(`[gw-bridge] ${a.join(' ')}\n`);

/** --name value pairs after the subcommand. */
export function parseArgs(argv) {
  const out = { command: argv[0] };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`unexpected argument ${a}`);
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
    out[a.slice(2)] = v;
    i++;
  }
  return out;
}

/** Where the broker listens: GW_BROKER names a socket, a pipe or broker.json; else <home>/run/broker.json. */
export function brokerAddress(env = process.env) {
  const given = env.GW_BROKER;
  const home = env.GW_HOME || path.join(os.homedir(), '.gaterook');
  const info = given && !given.endsWith('.sock') && !given.startsWith('\\\\.\\pipe\\')
    ? given : given ? null : path.join(home, 'run', 'broker.json');
  if (!info) return given;
  let parsed;
  try {
    // A broker that died while writing it leaves a file that isn't JSON: that is "not running" too.
    parsed = JSON.parse(fs.readFileSync(info, 'utf8'));
  } catch {
    throw Object.assign(new Error(NOT_RUNNING), { code: 'broker_unavailable' });
  }
  if (!parsed || typeof parsed.path !== 'string' || !parsed.path) {
    throw Object.assign(new Error(NOT_RUNNING), { code: 'broker_unavailable' });
  }
  return parsed.path;
}

/** One request to the broker: a JSON line out, a JSON line back. */
export function brokerCall(address, request, waitMs = BROKER_WAIT_MS) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(address);
    let buf = '';
    let done = false;
    const finish = (err, value) => {
      if (done) return;
      done = true;
      socket.destroy();
      clearTimeout(timer);
      err ? reject(err) : resolve(value);
    };
    const timer = setTimeout(() => finish(Object.assign(new Error('The GateRook broker didn\'t answer.'),
      { code: 'broker_timeout' })), waitMs);
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(JSON.stringify(request) + '\n'));
    socket.on('data', (d) => {
      buf += d;
      if (buf.length > 64 * 1024) return finish(new Error('The broker\'s answer is too long.'));
      const i = buf.indexOf('\n');
      if (i < 0) return;
      try {
        finish(null, JSON.parse(buf.slice(0, i)));
      } catch {
        finish(new Error('The broker\'s answer isn\'t JSON.'));
      }
    });
    socket.on('error', (e) => finish(Object.assign(new Error(NOT_RUNNING), { code: 'broker_unavailable', cause: e })));
    socket.on('end', () => finish(Object.assign(new Error(NOT_RUNNING), { code: 'broker_unavailable' })));
  });
}

/** The methods of the 2026-07-28 Tasks extension, whose Mcp-Name is the task's id. */
const TASK_METHODS = new Set(['tasks/get', 'tasks/update', 'tasks/cancel']);

/** The header value of Mcp-Name: as is when plain ASCII, else the base64 sentinel of the 2026-07-28 transport. */
export function headerName(value) {
  return /^[\x20-\x7e]*$/.test(value) && value.trim() === value ? value
    : `=?base64?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

/**
 * What the client declared in its legacy initialize, as the X-Gateway-Bridge-Client value the bridge repeats on every
 * later request: base64url of {capabilities, clientInfo: {name, title, version}}. Several clients can share a grant
 * (Claude Desktop's chat, its Code and Cowork sessions, its version probe), and a restarted core remembers none of
 * them, so each request says which client it comes from. Null when it doesn't fit in 4096 characters.
 */
export function clientHeader(params) {
  const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const declaration = { capabilities: isObject(params?.capabilities) ? params.capabilities : {} };
  if (isObject(params?.clientInfo)) {
    declaration.clientInfo = {};
    for (const field of ['name', 'title', 'version']) {
      if (typeof params.clientInfo[field] === 'string') declaration.clientInfo[field] = params.clientInfo[field];
    }
  }
  const value = Buffer.from(JSON.stringify(declaration), 'utf8').toString('base64url');
  return value.length <= MAX_CLIENT_HEADER ? value : null;
}

/**
 * The id of the JSON-RPC message that `start` begins, when that part says it: a string or a number that is a member
 * of the message itself, not of anything in it, and is whole there. Undefined when it doesn't (the id comes later,
 * there is none, or this isn't the start of a JSON object).
 */
export function leadingId(start) {
  const n = start.length;
  let i = 0;
  const space = () => {
    while (i < n && (start[i] === ' ' || start[i] === '\t' || start[i] === '\n' || start[i] === '\r')) i++;
  };
  /** Passes the string that starts at i; false when the part ends in it. */
  const string = () => {
    for (i++; i < n; i++) {
      if (start[i] === '\\') i++;
      else if (start[i] === '"') {
        i++;
        return true;
      }
    }
    return false;
  };
  /** Passes one value; false when the part ends in it. A number is whole only when something follows it. */
  const value = () => {
    if (start[i] === '"') return string();
    if (start[i] !== '{' && start[i] !== '[') {
      while (i < n && !',}] \t\n\r'.includes(start[i])) i++;
      return i < n;
    }
    for (let depth = 0; i < n;) {
      const c = start[i];
      if (c === '"') {
        if (!string()) return false;
        continue;
      }
      if (c === '{' || c === '[') depth++;
      else if ((c === '}' || c === ']') && --depth === 0) {
        i++;
        return true;
      }
      i++;
    }
    return false;
  };
  space();
  if (start[i] !== '{') return undefined;
  i++;
  for (;;) {
    space();
    const name = i;
    if (start[i] !== '"' || !string()) return undefined;
    const isId = start.slice(name, i) === '"id"';
    space();
    if (start[i] !== ':') return undefined;
    i++;
    space();
    const from = i;
    if (!value()) return undefined;
    if (isId) {
      try {
        const id = JSON.parse(start.slice(from, i));
        return typeof id === 'string' || typeof id === 'number' ? id : undefined;
      } catch {
        return undefined;
      }
    }
    space();
    if (start[i] !== ',') return undefined;
    i++;
  }
}

/**
 * Reads the client's messages from `input` (stdin) without ever holding more than it chose to, which readline would:
 * a line is read up to `maxLine` bytes, and one that goes on is cut there, the rest of it skipped, and its start
 * given to `onTooLong`; at most `maxInFlight` lines are handled at once (`onLine` returns a promise), and while more
 * wait the input is paused, so a client that doesn't wait for its answers fills its pipe, not the bridge's memory.
 * A line ends with \n, \r\n or \r, as readline has it, and the last one may end with the input. `onEnd` is called
 * when the input ended, `onIdle` each time nothing is in flight or waiting any more.
 */
export function readMessages(input, { onLine, onTooLong = () => {}, onEnd = () => {}, onIdle = () => {},
  maxLine = MAX_LINE, maxInFlight = MAX_IN_FLIGHT }) {
  const waiting = [];
  // The line being read: its pieces, their bytes (at most maxLine) and whether it went on beyond them.
  let parts = [];
  let length = 0;
  let cut = false;
  // A \r ended the last line: a \n right after it is part of that end.
  let afterCr = false;
  let inFlight = 0;
  let ended = false;
  let stopped = false;

  const idle = () => inFlight === 0 && waiting.length === 0;

  function pump() {
    while (!stopped && waiting.length > 0 && inFlight < maxInFlight) {
      const line = waiting.shift();
      inFlight++;
      Promise.resolve().then(() => onLine(line.toString('utf8'))).catch(() => {
        // A handler answers its own failures; nothing a message does ends the reader.
      }).finally(() => {
        inFlight--;
        pump();
        if (!stopped && idle()) onIdle();
      });
    }
    if (stopped || ended) return;
    if (waiting.length > 0) input.pause();
    else input.resume();
  }

  function take(chunk, from, to) {
    const keep = Math.min(to - from, maxLine - length);
    if (keep > 0) {
      parts.push(chunk.subarray(from, from + keep));
      length += keep;
    }
    if (to - from > keep) cut = true;
  }

  function finish() {
    const line = Buffer.concat(parts, length);
    const tooLong = cut;
    parts = [];
    length = 0;
    cut = false;
    if (tooLong) onTooLong(line.toString('utf8'));
    else if (line.length > 0) waiting.push(line);
  }

  function onData(chunk) {
    let from = 0;
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk[i];
      if (afterCr) {
        afterCr = false;
        if (c === 10) {
          from = i + 1;
          continue;
        }
      }
      if (c === 10 || c === 13) {
        take(chunk, from, i);
        finish();
        afterCr = c === 13;
        from = i + 1;
      }
    }
    take(chunk, from, chunk.length);
    pump();
  }

  function onInputEnd() {
    ended = true;
    if (length > 0 || cut) finish();
    onEnd();
    pump();
  }

  input.on('data', onData);
  input.on('end', onInputEnd);
  return {
    idle,
    /** Stops reading: nothing more is taken from the input or started. */
    stop() {
      stopped = true;
      input.off('data', onData);
      input.off('end', onInputEnd);
      input.pause();
    },
  };
}

/** Data lines of an SSE body, joined per event. */
export function sseData(body) {
  const out = [];
  for (const event of body.split(/\r?\n\r?\n/)) {
    const data = event.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, ''));
    if (data.length) out.push(data.join('\n'));
  }
  return out;
}

/**
 * The bridge itself; exported so that tests drive it without a process. `onStaleList` is called once when a client
 * that keeps its first tool list (Claude Desktop's agent mode) holds one the endpoint no longer publishes: the caller
 * ends the process, and the client connects again with the current list.
 */
export function createBridge({ endpoint, grant, client, env = process.env, write, brokerWaitMs = BROKER_WAIT_MS,
  onStaleList = null, listCheckMs = LIST_CHECK_MS, reconnectMs = RECONNECT_MS }) {
  let token = null;
  let negotiated = null;
  let declared = null;
  let fetching = null;
  let listChanged = false;
  let closed = false;
  let listening = false;
  let stream = null;
  let reconnect = null;
  let reconnectDelay = reconnectMs;
  let keepsFirstList = false;
  // What a 2026-07-28 client declared in the _meta of its last request: revision, capabilities and clientInfo.
  let modern = null;
  // Whether the core turned the bridge's own subscriptions/listen away: it isn't asked again.
  let listenRefused = false;
  // The first page of the last tools/list the client got, as JSON; its nextCursor names the whole list's hash.
  let listed = null;
  // The params of the tools/list that got it: the bridge lists as the client did, in its revision and for its
  // capabilities, so that an unchanged list compares equal.
  let listParams;
  let lists = 0;
  let listCheck = null;

  function close() {
    closed = true;
    clearTimeout(reconnect);
    clearTimeout(listCheck);
    stream?.destroy();
  }

  /** After a tool-list notification, wait for the client to list again; one that keeps its list is compared. */
  function watchList() {
    if (!keepsFirstList || !onStaleList || closed) return;
    clearTimeout(listCheck);
    listCheck = setTimeout(() => {
      void compareList().catch(() => {
        // The next notification compares again; a failed check never ends the bridge.
      });
    }, listCheckMs);
  }

  async function compareList() {
    const seen = lists;
    if (closed || listed === null) return;
    const msg = listParams === undefined ? { method: 'tools/list' } : { method: 'tools/list', params: listParams };
    const body = JSON.stringify({ jsonrpc: '2.0', id: 'gw-bridge-list', ...msg });
    let t = await tokenFor(false);
    let r = await post(t, body, msg);
    if (r.status === 401) {
      t = await tokenFor(true, t);
      r = await post(t, body, msg);
    }
    if (r.status !== 200 || !r.type.startsWith('application/json') || (t.instance && r.instance !== t.instance)) return;
    const current = JSON.parse(r.body).result;
    // The client may have listed again meanwhile: then it keeps up after all.
    if (!current || closed || lists !== seen || JSON.stringify(current) === listed) return;
    close();
    onStaleList();
  }

  /** Remembers the first page of a tools/list answer the client gets. */
  function noteList(msg, text) {
    if (msg?.method !== 'tools/list' || msg.params?.cursor != null) return;
    try {
      const answer = JSON.parse(text);
      if (answer?.id === msg.id && answer.result) listed = JSON.stringify(answer.result);
    } catch {
      // The answer goes through as it is.
    }
  }

  /**
   * Whether the bridge listens for the endpoint's tool list itself: a 2026-07-28 client that keeps its first list, once
   * that list is known. Such a client opens no stream to hear of a change, and has no GET stream to be told on.
   */
  function watchesModern() {
    return modern !== null && keepsFirstList && Boolean(onStaleList) && listed !== null && !listenRefused;
  }

  /**
   * One authenticated notification stream per stdio client, kept separate from its concurrent POST requests: after a
   * 2025 initialize that advertises tools.listChanged the endpoint's GET stream, whose notifications go to the client;
   * for a 2026-07-28 client that keeps its first list the bridge's own subscriptions/listen of the tool list.
   */
  function listen() {
    if (closed || listening) return;
    const own = watchesModern();
    if (!own && (!listChanged || !negotiated)) return;
    listening = true;
    void receiveNotifications(own).catch(() => {
      // A disconnected stream must not invent a JSON-RPC response or interrupt calls in flight.
    }).finally(() => {
      listening = false;
      stream = null;
      if (!closed && (own ? watchesModern() : listChanged)) {
        reconnect = setTimeout(listen, reconnectDelay);
        reconnectDelay = Math.min(reconnectDelay * 2, 30_000);
      }
    });
  }

  /**
   * The stream's events until it ends. `own` is the bridge's own subscriptions/listen, declared as the client declares
   * its requests so that the core tells of the list that client gets: nothing of it reaches the client, which didn't
   * ask for it, and its acknowledgement starts a comparison too, since the list may have changed before it opened.
   */
  async function receiveNotifications(own) {
    let t = await tokenFor(false);
    for (let attempt = 0; attempt < 2 && !closed; attempt++) {
      const answer = await new Promise((resolve, reject) => {
        const headers = { Accept: 'text/event-stream', Authorization: `Bearer ${t.value}` };
        let body;
        if (own) {
          const meta = { [META_VERSION]: modern.version, [META_CAPABILITIES]: modern.capabilities };
          if (modern.clientInfo !== undefined) meta[META_CLIENT] = modern.clientInfo;
          body = JSON.stringify({ jsonrpc: '2.0', id: LISTEN_ID, method: 'subscriptions/listen',
            params: { notifications: { toolsListChanged: true }, _meta: meta } });
          headers['Content-Type'] = 'application/json';
          headers['MCP-Protocol-Version'] = modern.version;
          headers['Mcp-Method'] = 'subscriptions/listen';
        } else {
          headers['MCP-Protocol-Version'] = negotiated;
        }
        const req = http.request({
          host: '127.0.0.1', port: Number(t.url.port), path: t.url.pathname, method: own ? 'POST' : 'GET',
          agent: false, headers, timeout: REQUEST_WAIT_MS,
        }, async (res) => {
          const events = res.statusCode === 200
            && String(res.headers['content-type'] || '').startsWith('text/event-stream');
          if (closed || !events) {
            res.destroy();
            resolve({ status: res.statusCode, events });
            return;
          }
          const answeredBy = res.headers[INSTANCE_HEADER];
          if (t.instance && answeredBy !== t.instance) {
            // Verify the new core instance before consuming any of its stream.
            res.pause();
            let current;
            try { current = await tokenFor(true, t); } catch { /* The broker is unavailable. */ }
            if (!current?.instance || current.instance !== answeredBy) {
              if (token === current || token === t) token = null;
              res.destroy();
              reject(new Error(NOT_RUNNING));
              return;
            }
          }
          if (closed) {
            res.destroy();
            resolve({ status: res.statusCode, events });
            return;
          }
          reconnectDelay = reconnectMs;
          let buffer = '';
          let data = [];
          let eventSize = 0;
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            buffer += chunk;
            if (buffer.length + eventSize > 1024 * 1024) {
              req.destroy(new Error('The notification is larger than 1 MiB.'));
              return;
            }
            let end;
            while ((end = buffer.indexOf('\n')) !== -1) {
              const line = buffer.slice(0, end).replace(/\r$/, '');
              buffer = buffer.slice(end + 1);
              if (!line) {
                if (data.length && !closed) {
                  try {
                    const message = JSON.parse(data.join('\n'));
                    if (message?.jsonrpc === '2.0' && typeof message.method === 'string' && message.id === undefined) {
                      if (own) {
                        if (message.method === 'notifications/tools/list_changed'
                          || message.method === 'notifications/subscriptions/acknowledged') watchList();
                      } else {
                        // Watch first: a tools/list that the notification prompts then always cancels the comparison.
                        if (message.method === 'notifications/tools/list_changed') watchList();
                        write(JSON.stringify(message));
                      }
                    }
                  } catch { /* Invalid events are never written to the client's JSON-RPC stream. */ }
                }
                data = [];
                eventSize = 0;
              } else if (line.startsWith('data:')) {
                const value = line.slice(5).replace(/^ /, '');
                data.push(value);
                eventSize += value.length;
              }
            }
          });
          res.on('end', () => resolve({ status: 200, events }));
          res.on('error', reject);
          res.resume();
        });
        stream = req;
        req.on('timeout', () => req.destroy(new Error('The notification stream stopped responding.')));
        req.on('error', (error) => {
          if (error.code === 'ECONNREFUSED' && token === t) token = null;
          reject(error);
        });
        req.end(body);
      });
      if (!answer.events && answer.status === 405) listChanged = false;
      // A core that answers the subscription with anything but its stream would turn it away again: a JSON error of a
      // core without subscriptions/listen, a request it refuses. A busy or failing one is asked again later.
      if (own && !answer.events && answer.status !== 401 && answer.status !== 429 && answer.status < 500) {
        listenRefused = true;
      }
      if (answer.status !== 401 || attempt > 0 || closed) return;
      t = await tokenFor(true, t);
    }
  }

  /**
   * The token to send with. `force` asks the broker for a new one — unless another message already replaced `stale`,
   * the token that was just refused. Messages that need a token at the same moment share one broker request, so a
   * burst of calls (or of 401s after the token expired) takes one token, not one each: a grant keeps one live token
   * for each program that uses it, up to a small bound.
   */
  function tokenFor(force, stale = null) {
    const usable = token && token.exp - Date.now() > 60_000;
    if (usable && (!force || (stale !== null && token !== stale))) return Promise.resolve(token);
    if (!fetching) fetching = fetchToken().finally(() => { fetching = null; });
    return fetching;
  }

  async function fetchToken() {
    token = null;
    const answer = await brokerCall(brokerAddress(env), {
      v: 1, op: 'token', client, endpoint, grant, pid: process.pid, bridge: VERSION,
    }, brokerWaitMs);
    if (!answer || answer.ok !== true) {
      throw Object.assign(new Error(answer && answer.message ? answer.message : NOT_RUNNING),
        { code: answer && answer.error ? answer.error : 'core_unavailable' });
    }
    let url;
    try {
      url = new URL(answer.url);
    } catch {
      throw new Error('The broker named an endpoint URL the bridge doesn\'t accept.');
    }
    // Only the local core, only this endpoint: a broker (or anything posing as one) can't send the token elsewhere.
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !/^\d+$/.test(url.port)
      || url.pathname !== `/mcp/${endpoint}` || url.search || url.username || url.password) {
      throw new Error('The broker named an endpoint URL the bridge doesn\'t accept.');
    }
    token = { value: answer.token, url, exp: Date.parse(answer.expiresAt), instance: answer.instance };
    return token;
  }

  /**
   * One POST to the core. An event stream that the core run of the token answers goes to `onEvent` event by event as
   * it arrives (a call's progress and log messages, then its answer); anything else is read whole, so that an answer
   * of another run can be checked before any of it is passed on.
   */
  function post(t, body, msg, onEvent = null) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${t.value}`,
    };
    const meta = msg && msg.params && msg.params._meta;
    const revision = meta && meta[META_VERSION];
    if (revision) {
      headers['MCP-Protocol-Version'] = revision;
      headers['Mcp-Method'] = msg.method;
      const name = msg.method === 'resources/read' ? msg.params.uri
        : (msg.method === 'tools/call' || msg.method === 'prompts/get') ? msg.params.name
          : TASK_METHODS.has(msg.method) ? msg.params.taskId : null;
      if (typeof name === 'string') headers['Mcp-Name'] = headerName(name);
    } else if (msg && msg.method !== 'initialize') {
      if (negotiated) headers['MCP-Protocol-Version'] = negotiated;
      if (declared) headers[CLIENT_HEADER] = declared;
    }
    return new Promise((resolve, reject) => {
      // agent: false — straight to 127.0.0.1: Node's global agent follows HTTP_PROXY under NODE_USE_ENV_PROXY and
      // would hand the token to a proxy (review K1-11).
      const req = http.request({
        host: '127.0.0.1', port: Number(t.url.port), path: t.url.pathname, method: 'POST', headers,
        timeout: REQUEST_WAIT_MS, agent: false,
      }, (res) => {
        const type = String(res.headers['content-type'] || '');
        if (onEvent && res.statusCode === 200 && type.startsWith('text/event-stream')
          && (!t.instance || res.headers[INSTANCE_HEADER] === t.instance)) {
          let buffer = '';
          let size = 0;
          res.setEncoding('utf8');
          res.on('data', (c) => {
            size += Buffer.byteLength(c);
            if (size > MAX_ANSWER) {
              req.destroy(new Error('The answer is larger than 64 MiB.'));
              return;
            }
            buffer += c;
            for (let m = /\r?\n\r?\n/.exec(buffer); m; m = /\r?\n\r?\n/.exec(buffer)) {
              const event = buffer.slice(0, m.index);
              buffer = buffer.slice(m.index + m[0].length);
              for (const data of sseData(event)) onEvent(data);
            }
          });
          res.on('end', () => {
            for (const data of sseData(buffer)) onEvent(data);
            resolve({ status: res.statusCode, type, instance: res.headers[INSTANCE_HEADER], body: '', streamed: true });
          });
          res.on('error', reject);
          return;
        }
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > MAX_ANSWER) {
            req.destroy(new Error('The answer is larger than 64 MiB.'));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => resolve({
          status: res.statusCode, type: String(res.headers['content-type'] || ''),
          instance: res.headers[INSTANCE_HEADER], body: Buffer.concat(chunks).toString('utf8'),
        }));
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new Error('GateRook didn\'t answer in time.')));
      req.on('error', (e) => reject(Object.assign(new Error(e.code === 'ECONNREFUSED' ? NOT_RUNNING : e.message),
        { code: e.code === 'ECONNREFUSED' ? 'core_unavailable' : e.code })));
      req.end(body);
    });
  }

  function reply(id, code, message) {
    if (id === undefined) return;
    write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }));
  }

  function messageFor(e) {
    switch (e.code) {
      case 'grant_revoked':
        return `Access to ${endpoint} was revoked in GateRook. Remove this extension in Claude: Settings › `
          + 'Extensions, or connect again from GateRook.';
      default:
        return e.message || NOT_RUNNING;
    }
  }

  /**
   * A line longer than MAX_LINE, of which `start` was read: answered when that part says the message's id, else only
   * logged (a notification, or a request whose id comes later: there is nobody to answer).
   */
  function tooLong(start) {
    const id = leadingId(start);
    if (id === undefined) {
      log('dropped a message longer than 1 MiB: the part that was read doesn\'t say its id');
      return;
    }
    reply(id, -32600, 'The message is larger than 1 MiB, the most GateRook takes.');
  }

  async function handle(line) {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
      return;
    }
    const id = msg && typeof msg === 'object' && !Array.isArray(msg) ? msg.id : undefined;
    const meta = msg?.params?._meta;
    if (msg?.method === 'initialize') {
      keepsFirstList = KEEPS_FIRST_LIST.test(String(msg.params?.clientInfo?.name ?? ''));
      if (!meta?.[META_VERSION]) declared = clientHeader(msg.params);
    } else if (msg?.method === 'tools/list' && msg.params?.cursor == null) {
      // The client lists again: it keeps up with notifications, and nothing is compared for the last one.
      lists++;
      clearTimeout(listCheck);
      listParams = msg.params;
    }
    if (typeof meta?.[META_VERSION] === 'string') {
      // 2026-07-28 has no initialize: every request says which revision and which client it comes from.
      modern = { version: meta[META_VERSION], capabilities: meta[META_CAPABILITIES], clientInfo: meta[META_CLIENT] };
      if (typeof meta[META_CLIENT]?.name === 'string') keepsFirstList = KEEPS_FIRST_LIST.test(meta[META_CLIENT].name);
    }
    try {
      const held = token;
      let t = await tokenFor(false);
      let r;
      const onEvent = (data) => {
        noteList(msg, data);
        write(data.trim());
      };
      try {
        r = await post(t, line, msg, onEvent);
      } catch (e) {
        // Nobody got the request. A token kept from before may name the port of a core that has since moved
        // (Settings › Local API, a restart): the broker knows the current URL, and sending again is safe.
        if (e.code !== 'core_unavailable' || t !== held) {
          token = null;
          throw e;
        }
        t = await tokenFor(true, held);
        r = await post(t, line, msg, onEvent);
      }
      if (r.status === 401) {
        t = await tokenFor(true, t);
        r = await post(t, line, msg, onEvent);
      }
      if (t.instance && r.instance !== t.instance) {
        // Another run of the core has another id, and it may still accept a token issued before its restart. The
        // broker vouches for the run it gets tokens from now: an answer from that run goes through (it already
        // ran there, so it isn't sent again); an answer from any other program on the port goes nowhere, and that
        // program gets no further request with a token.
        let current = null;
        try {
          current = await tokenFor(true, t);
        } catch {
          // No broker, no core: not running.
        }
        if (!current || !current.instance || current.instance !== r.instance) {
          token = null;
          reply(id, -32603, NOT_RUNNING);
          return;
        }
      }
      if (r.status === 202) {
        if (msg?.method === 'notifications/initialized') listen();
        return;
      }
      if (r.type.startsWith('text/event-stream')) {
        if (!r.streamed) {
          for (const data of sseData(r.body)) onEvent(data);
        }
        if (msg?.method === 'tools/list' && watchesModern()) listen();
        return;
      }
      if (r.type.startsWith('application/json') && r.body.trim()) {
        if (msg.method === 'initialize') {
          try {
            const result = JSON.parse(r.body).result;
            negotiated = result?.protocolVersion ?? negotiated;
            listChanged = result?.capabilities?.tools?.listChanged === true;
          } catch {
            // The answer goes through as it is.
          }
        }
        noteList(msg, r.body);
        write(r.body.trim());
        // Now there is a list to keep up with: a 2026-07-28 client that keeps it has no stream that would tell. A 2025
        // client's GET stream still opens after its notifications/initialized.
        if (msg?.method === 'tools/list' && watchesModern()) listen();
        return;
      }
      reply(id, -32603, `GateRook answered HTTP ${r.status}.`);
    } catch (e) {
      log(`${msg && msg.method ? msg.method : 'message'} failed: ${e.code || ''} ${e.message}`);
      reply(id, -32603, messageFor(e));
    }
  }

  return { handle, tooLong, tokenFor, close, state: () => ({ negotiated, hasToken: token !== null }) };
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === '--version') {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  let args;
  try {
    args = parseArgs(argv);
    if (args.command !== 'stdio') throw new Error('usage: gw-bridge.mjs stdio --endpoint <slug> --grant <gr_…>');
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(args.endpoint || '')) throw new Error('--endpoint is a slug');
    if (!/^gr_[a-z0-9]{12}$/.test(args.grant || '')) throw new Error('--grant is an access id gr_…');
  } catch (e) {
    log(e.message);
    process.exitCode = 3;
    return;
  }
  const client = args.client || process.env.GW_CLIENT || 'claude-desktop';
  let ending = false;
  let messages = null;
  // Stop reading once nothing is in flight; Node exits when stdout has written every answer.
  const endWhenIdle = () => {
    if (!ending || !messages.idle()) return;
    messages.stop();
    process.stdin.destroy();
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  const bridge = createBridge({
    endpoint: args.endpoint, grant: args.grant, client, write: (line) => process.stdout.write(line + '\n'),
    onStaleList: () => {
      log('the endpoint\'s tools changed and this client keeps its first list: ending, so that it connects again');
      ending = true;
      endWhenIdle();
    },
  });
  // Lines of bounded length, a bounded number of them in flight: the client can't make the bridge hold more.
  messages = readMessages(process.stdin, {
    onLine: (line) => bridge.handle(line),
    onTooLong: (start) => bridge.tooLong(start),
    onIdle: endWhenIdle,
    onEnd: () => bridge.close(),
  });
}

function invokedDirectly() {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main().catch((e) => {
    log(e.message);
  });
}
