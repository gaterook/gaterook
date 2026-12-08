export function parsePairingLink(value) {
  const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{3,4})\/#([A-Za-z0-9_-]{43})$/.exec(value.trim());
  if (!match || Number(match[1]) < 1024 || Number(match[1]) > 65535) {
    throw new Error('Paste the complete pairing link from the GateRook dialog.');
  }
  return {endpoint: 'http://127.0.0.1:' + match[1], token: match[2]};
}

export function activeToken(reply, previous) {
  if (reply?.ok !== true || typeof reply.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(reply.token)
      || reply.token === previous) throw new Error('GateRook did not confirm the pairing. Request a new link.');
  return reply.token;
}

export function validCommand(command) {
  if (!command || typeof command.id !== 'string'
      || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(command.id)) return false;
  if (command.action === 'open_link') {
    return Object.keys(command).length === 3 && typeof command.ref === 'string' && /^l[1-9]\d{0,4}$/.test(command.ref);
  }
  return Object.keys(command).length === 2 && ['up', 'down', 'top', 'bottom', 'links'].includes(command.action);
}

// The popup may contact only the literal loopback origin validated above. The pairing fragment never goes on the wire.
export async function post(connection, path, body, signal, keepalive = false) {
  const response = await fetch(connection.endpoint + '/' + path, {
    method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
    headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + connection.token},
    body: JSON.stringify(body), signal, keepalive,
  });
  if (!response.ok) {
    if (response.status === 409 && path === 'attach') {
      throw new Error('Preferences could not finish copying. Check that the task browser has this site open and can accept preference cookies, or clear the checkbox to share the tab.');
    }
    if (response.status === 403 && path === 'attach') {
      throw new Error('Approve this site in the GateRook task and request a new pairing link.');
    }
    throw new Error('Sharing ended. To reconnect, request a new link in GateRook.');
  }
  if (response.status === 204 || path === 'stop' || path === 'result') return null;
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', {fatal: true});
  let total = 0, json = '';
  for (;;) {
    const {value, done} = await reader.read();
    if (done) return JSON.parse(json + decoder.decode());
    total += value.byteLength;
    if (total > 1024) {
      await reader.cancel();
      throw new Error('GateRook returned an invalid response.');
    }
    json += decoder.decode(value, {stream: true});
  }
}
