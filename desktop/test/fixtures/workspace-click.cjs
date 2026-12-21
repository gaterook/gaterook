// Loaded only by the opt-in renderer test. No credential store, external app,
// network request, core or OAuth provider participates in these clicks.
const assert = require('node:assert/strict');
const { app, BrowserWindow, ipcMain } = require('electron');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const home = process.env.HOME;
app.setName('GateRook Click Test');
app.setPath('userData', join(home, 'test-window'));
app.enableSandbox();

async function exercise() {
  const win = new BrowserWindow({
    width: 400,
    height: 200,
    show: false,
    webPreferences: {
      sandbox: true,
      nodeIntegration: false,
      contextIsolation: true,
      preload: join(home, 'preload.cjs'),
    },
  });
  const wc = win.webContents;
  const calls = [];
  const login = Promise.withResolvers();
  const trackerCalls = [];
  for (const method of ['integration.begin', 'integration.result']) {
    ipcMain.handle('workspace:' + method, (event, input) => {
      assert.equal(event.senderFrame, wc.mainFrame);
      trackerCalls.push([method, input]);
      return { value: true };
    });
  }
  for (const method of ['agent.connect', 'agent.cancel']) {
    ipcMain.handle('workspace:' + method, (event, input) => {
      assert(event.senderFrame === wc.mainFrame && win.isFocused() && wc.isFocused());
      assert.deepEqual(input, { id: 'cursor' });
      calls.push(method);
      if (method === 'agent.cancel') {
        login.resolve({ error: 'CANCELLED' });
        return { value: true };
      }
      return login.promise;
    });
  }
  const page = `<!doctype html>
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-fixture'; script-src 'nonce-fixture'">
    <style nonce="fixture">button {width:320px;height:95px}</style>
    <button data-agent-id="cursor" data-agent-action="connect"><span>Connect</span></button>
    <dialog><input type="checkbox" data-tracker-scope="org/api" checked>
      <input type="checkbox" data-tracker-scope="org/web">
      <button data-tracker-action="confirm" data-tracker-id="proposal">Continue</button>
    </dialog>
    <script nonce="fixture">
      const button=document.querySelector('button');
      const review=document.querySelector('dialog');
      const confirmReview=review.querySelector('button');
      let scopes=['org/api'];
      confirmReview.onclick=()=>window.workspace['integration.result']({id:'proposal',scopes})
        .then(r=>replies.push(r.error??r.value));
      let replies=[],mode='direct';
      button.addEventListener('click',()=>{
        if(mode==='tracker'){
          window.workspace['integration.begin']({provider:'github',method:'signin'})
            .then(r=>replies.push(r.error??r.value));
          return;
        }
        const action=mode==='wrong-action'?'cancel':button.dataset.agentAction;
        function submit(){
          window.workspace['agent.'+action]({id:mode==='wrong-id'?'codex':'cursor'}).then(r=>replies.push(r.error??r.value));
        }
        if(mode==='delayed')setTimeout(submit,0);
        else { submit();submit(); }
      });
    </script>`;
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(page));
  win.show();
  win.focus();
  wc.focus();
  const evaluate = (js) => wc.executeJavaScript(js);
  async function waitFor(js) {
    for (let n = 0; n < 100; n++) {
      if (await evaluate(js)) return;
      await delay(20);
    }
    throw new Error('Timed out: ' + js);
  }
  await waitFor('document.hasFocus()');
  await evaluate('button.click()');
  await waitFor('replies.length===2');
  for (const mode of ['wrong-id', 'wrong-action', 'delayed', 'direct']) {
    await evaluate('replies=[];mode=' + JSON.stringify(mode));
    for (const type of ['mouseDown', 'mouseUp'])
      wc.sendInputEvent({ type, x: 64, y: 42, button: 'left', clickCount: 1 });
    await waitFor('replies.length===' + (['direct', 'delayed'].includes(mode) ? 1 : 2));
    assert(await evaluate("replies.every(x=>x==='DENIED')"));
    assert.deepEqual(calls, mode === 'direct' ? ['agent.connect'] : []);
  }
  await evaluate("button.dataset.agentAction='cancel';button.focus();replies=[]");
  for (const type of ['keyDown', 'char', 'keyUp']) wc.sendInputEvent({ type, keyCode: 'Space' });
  await waitFor('replies.length===3');
  assert.deepEqual(calls, ['agent.connect', 'agent.cancel']);
  assert.deepEqual(await evaluate('replies.sort()'), ['CANCELLED', 'DENIED', true]);
  const space = () => {
    for (const type of ['keyDown', 'char', 'keyUp']) wc.sendInputEvent({ type, keyCode: 'Space' });
  };
  await evaluate(`mode='tracker'; replies=[]; button.dataset.trackerAction='signin';
    button.dataset.trackerProvider='github'; button.click()`);
  await waitFor("replies[0]==='DENIED'");
  space();
  await waitFor('replies[1]===true');
  await evaluate("review.showModal(); confirmReview.focus(); scopes=['org/api','org/web']");
  space();
  await waitFor("replies[2]==='DENIED'");
  await evaluate("scopes=['org/api']");
  space();
  await waitFor('replies[3]===true');
  assert.deepEqual(trackerCalls, [
    ['integration.begin', { provider: 'github', method: 'signin' }],
    ['integration.result', { id: 'proposal', scopes: ['org/api'] }],
  ]);
  win.close();
}

app
  .whenReady()
  .then(exercise)
  .then(
    () => app.exit(0),
    (error) => {
      console.error(error);
      app.exit(1);
    },
  );
