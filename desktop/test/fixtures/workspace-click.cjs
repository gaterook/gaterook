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
  const browserCalls = [];
  ipcMain.handle('workspace:browser', (event, action, input) => {
    assert.equal(event.senderFrame, wc.mainFrame);
    browserCalls.push([action, input]);
    return { value: true };
  });
  const computerCalls = [];
  ipcMain.handle('workspace:computer', (event, action, input) => {
    assert.equal(event.senderFrame, wc.mainFrame);
    computerCalls.push([action, input]);
    return { value: true };
  });
  const trackerCalls = [];
  const mergeCalls = [];
  ipcMain.handle('workspace:review-allow', (event, input) => {
    mergeCalls.push(input);
    return { value: true };
  });
  const deletions = [];
  ipcMain.handle('workspace:run.delete', (event, input, pressed) => {
    deletions.push([input, pressed]);
    return { value: pressed };
  });
  for (const method of ['integration.begin', 'integration.result', 'repository.trust']) {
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
    <dialog id="token"><input type="password" value="example-token">
      <button data-tracker-action="token" data-tracker-provider="jira" data-tracker-id="account">Continue</button></dialog>
    <dialog>
      <select id="signin-profile"><option value="example">Example</option></select>
      <div id="signin-sites"><button data-exclude-site="mail.example">Exclude</button></div>
    </dialog>
    <button data-web="import">Import cookies</button>
    <dialog><ul id="signin-review"></ul><button data-import-profile="example">Import 2 sites</button></dialog>
    <dialog><button data-allow-site="https://shop.example" data-run-id="run">Allow for run</button></dialog>
    <dialog><p id="trust-place">~/work/orders</p><button data-trust-folder="orders">Trust folder</button></dialog>
    <dialog><div id="merge-targets"><p data-merge-folder="orders" data-merge-target="main">main</p>
      <p data-merge-folder="docs" data-merge-target="develop">develop</p></div>
      <button data-merge-run="run">Merge</button></dialog>
    <dialog><button data-delete-run="run">Delete chat</button></dialog>
    <section id="app-access"><button data-app-answer="run" data-question-id="apps" data-run-id="run">Allow for run</button></section>
    <script nonce="fixture">
      const button=document.querySelector('button');
      const review=document.querySelector('dialog');
      const confirmReview=review.querySelector('button');
      let scopes=['org/api'];
      confirmReview.onclick=()=>window.workspace['integration.result']({id:'proposal',scopes})
        .then(r=>replies.push(r.error??r.value));
      const tokenWindow=document.querySelector('#token');
      const enter=tokenWindow.querySelector('button');
      let entered={provider:'jira',id:'account',token:'example-token'};
      enter.onclick=()=>{
        const submit=()=>window.workspace['integration.begin'](entered).then(r=>replies.push(r.error??r.value));
        if(mode==='delayed')setTimeout(submit,0);
        else { submit();submit(); }
      };
      let replies=[],mode='direct';
      const sites=document.querySelector('#signin-sites');
      const exclude=sites.querySelector('[data-exclude-site]');
      const selection={profile:'example',domain:'mail.example'};
      exclude.onclick=()=>{
        const submit=()=>window.workspaceBrowser('excludeSite',selection).then(r=>replies.push(r.error??r.value));
        if(mode==='delayed')setTimeout(submit,0);
        else { submit();submit(); }
      };
      const importing=document.querySelector('[data-web=import]');
      importing.onclick=()=>{
        const submit=()=>window.workspaceBrowser('profiles',{}).then(r=>replies.push(r.error??r.value));
        if(mode==='delayed')setTimeout(submit,0);
        else { submit();submit(); }
      };
      const copy=document.querySelector('[data-import-profile]');
      const source={profile:'example'};
      copy.onclick=()=>{
        const submit=()=>window.workspaceBrowser('import',source).then(r=>replies.push(r.error??r.value));
        if(mode==='delayed')setTimeout(submit,0);
        else { submit();submit(); }
      };
      const allow=document.querySelector('[data-allow-site]');
      const site={origin:'https://shop.example',runId:'run'};
      allow.onclick=()=>{
        const submit=()=>window.workspaceBrowser('siteAllow',site).then(r=>replies.push(r.error??r.value));
        if(mode==='delayed')setTimeout(submit,0);
        else { submit();submit(); }
      };
      const trust=document.querySelector('[data-trust-folder]');
      let answer={id:'orders',trusted:true};
      trust.onclick=()=>{
        const submit=()=>window.workspace['repository.trust'](answer).then(r=>replies.push(r.error??r.value));
        if(mode==='delayed')setTimeout(submit,0);
        else { submit();submit(); }
      };
      const merge=document.querySelector('[data-merge-run]');
      let merges={id:'run',targets:{orders:'main',docs:'develop'}};
      merge.onclick=()=>{
        const submit=()=>window.workspace['review.allow'](merges).then(r=>replies.push(r.error??r.value));
        if(mode==='delayed')setTimeout(submit,0);
        else { submit();submit(); }
      };
      const erase=document.querySelector('[data-delete-run]');
      let deletion={id:'run',revision:4};
      erase.onclick=()=>{
        const submit=()=>window.workspace['run.delete'](deletion).then(r=>replies.push(r.value));
        if(mode==='delayed')setTimeout(submit,0);
        else { submit();submit(); }
      };
      const apps=document.querySelector('[data-app-answer]');
      let decision={runId:'run',question:'apps',choice:'run'};
      apps.onclick=()=>{
        const submit=()=>window.workspaceComputer('answer',decision).then(r=>replies.push(r.error??r.value));
        if(mode==='delayed')setTimeout(submit,0);
        else { submit();submit(); }
      };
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

  // A token goes on only after a real click in its window, for the account that the button names, and only once.
  trackerCalls.length = 0;
  await evaluate("review.close(); mode='direct'; tokenWindow.showModal(); enter.focus(); replies=[]; enter.click()");
  await waitFor('replies.length===2');
  assert.deepEqual(await evaluate('replies'), ['DENIED', 'DENIED']);
  for (const [setup, expected] of [
    ["entered.provider='github'", ['DENIED', 'DENIED']],
    ["entered.provider='jira'; entered.id='other'", ['DENIED', 'DENIED']],
    ["delete entered.id", ['DENIED', 'DENIED']],
    ["entered.id='account'; entered.method='signin'", ['DENIED', 'DENIED']],
    ["delete entered.method; tokenWindow.querySelector('input').type='text'", ['DENIED', 'DENIED']],
    ["tokenWindow.querySelector('input').type='password'; mode='delayed'", ['DENIED']],
    ["mode='direct'", ['DENIED', true]],
  ]) {
    await evaluate('replies=[];' + setup);
    space();
    await waitFor('replies.length===' + expected.length);
    assert.deepEqual(await evaluate('replies.sort()'), expected, setup);
  }
  assert.deepEqual(trackerCalls, [
    ['integration.begin', { provider: 'jira', id: 'account', token: 'example-token' }],
  ]);

  await evaluate(`tokenWindow.close(); exclude.closest('dialog').showModal(); exclude.focus();
    replies=[]; exclude.click()`);
  await waitFor('replies.length===2');
  assert.deepEqual(await evaluate('replies'), ['DENIED', 'DENIED']);
  for (const [setup, expected] of [
    ["sites.id='outside-list'", ['DENIED', 'DENIED']],
    ["sites.id='signin-sites'; selection.domain='other.example'", ['DENIED', 'DENIED']],
    ["selection.domain='mail.example'; selection.profile='other'", ['DENIED', 'DENIED']],
    ["selection.profile='example'; mode='delayed'", ['DENIED']],
    ["mode='direct'", ['DENIED', true]],
  ]) {
    await evaluate('replies=[];' + setup);
    space();
    await waitFor('replies.length===' + expected.length);
    assert.deepEqual(await evaluate('replies.sort()'), expected);
  }
  // Browser profiles are looked up only after a real click on Import cookies.
  await evaluate("exclude.closest('dialog').close(); importing.focus(); replies=[]; importing.click()");
  await waitFor('replies.length===2');
  assert.deepEqual(await evaluate('replies'), ['DENIED', 'DENIED']);
  for (const [setup, expected] of [
    ["mode='delayed'", ['DENIED']],
    ["mode='direct'; importing.dataset.web='connect'", ['DENIED', 'DENIED']],
    ["importing.dataset.web='import'", ['DENIED', true]],
  ]) {
    await evaluate('replies=[];' + setup);
    space();
    await waitFor('replies.length===' + expected.length);
    assert.deepEqual(await evaluate('replies.sort()'), expected);
  }
  // Sign-ins are copied only after a real click on Import under the reviewed sites of this profile, and only once.
  await evaluate("copy.closest('dialog').showModal(); copy.focus(); replies=[]; copy.click()");
  await waitFor('replies.length===2');
  assert.deepEqual(await evaluate('replies'), ['DENIED', 'DENIED']);
  for (const [setup, expected] of [
    ["source.profile='other'", ['DENIED', 'DENIED']],
    ["source.profile='example'; copy.previousElementSibling.id='signin-sites'", ['DENIED', 'DENIED']],
    ["copy.previousElementSibling.id='signin-review'; mode='delayed'", ['DENIED']],
    ["mode='direct'", ['DENIED', true]],
  ]) {
    await evaluate('replies=[];' + setup);
    space();
    await waitFor('replies.length===' + expected.length);
    assert.deepEqual(await evaluate('replies.sort()'), expected);
  }
  // Only a real click on the button that names this site and this run allows it, and only once.
  await evaluate("copy.closest('dialog').close(); allow.closest('dialog').showModal(); allow.focus()");
  await evaluate('replies=[]; allow.click()');
  await waitFor('replies.length===2');
  assert.deepEqual(await evaluate('replies'), ['DENIED', 'DENIED']);
  for (const [setup, expected] of [
    ["site.origin='https://other.example'", ['DENIED', 'DENIED']],
    ["site.origin='https://shop.example'; site.runId='other'", ['DENIED', 'DENIED']],
    ["site.runId='run'; mode='delayed'", ['DENIED']],
    ["mode='direct'; allow.closest('dialog').close(); allow.closest('dialog').show(); allow.focus()", ['DENIED', true]],
  ]) {
    await evaluate('replies=[];' + setup);
    space();
    await waitFor('replies.length===' + expected.length);
    assert.deepEqual(await evaluate('replies.sort()'), expected);
  }
  await evaluate("replies=[]; document.body.append(allow); allow.focus()");
  space();
  await waitFor('replies.length===2');
  assert.deepEqual(await evaluate('replies'), ['DENIED', 'DENIED'], 'outside of its question');
  // An app is allowed only by a real click on the button of its question, for this run and this answer, and only once.
  await evaluate("apps.focus(); replies=[]; apps.click()");
  await waitFor('replies.length===2');
  assert.deepEqual(await evaluate('replies'), ['DENIED', 'DENIED']);
  for (const [setup, expected] of [
    ["decision.choice='always'", ['DENIED', 'DENIED']],
    ["decision.choice='run'; decision.question='other'", ['DENIED', 'DENIED']],
    ["decision.question='apps'; decision.runId='other'", ['DENIED', 'DENIED']],
    ["decision.runId='run'; apps.parentElement.id='elsewhere'", ['DENIED', 'DENIED']],
    ["apps.parentElement.id='app-access'; mode='delayed'", ['DENIED']],
    ["mode='direct'", ['DENIED', true]],
  ]) {
    await evaluate('replies=[];' + setup);
    space();
    await waitFor('replies.length===' + expected.length);
    assert.deepEqual(await evaluate('replies.sort()'), expected, setup);
  }
  assert.deepEqual(computerCalls, [['answer', { runId: 'run', question: 'apps', choice: 'run' }]]);
  // Trust in a folder needs a real click on the button under its place, and only once. Ending it needs none.
  trackerCalls.length = 0;
  await evaluate("trust.closest('dialog').showModal(); trust.focus()");
  for (const trusted of ['true', 'undefined', 'null', '0', "'false'"]) {
    await evaluate("replies=[]; answer={id:'orders',trusted:" + trusted + '}; trust.click()');
    await waitFor('replies.length===2');
    assert.deepEqual(await evaluate('replies'), ['DENIED', 'DENIED'], trusted);
  }
  for (const [setup, expected] of [
    ["answer={id:'web',trusted:true}", ['DENIED', 'DENIED']],
    ["answer={id:'orders',trusted:true}; trust.previousElementSibling.id='elsewhere'", ['DENIED', 'DENIED']],
    ["trust.previousElementSibling.id='trust-place'; mode='delayed'", ['DENIED']],
    ["mode='direct'", ['DENIED', true]],
  ]) {
    await evaluate('replies=[];' + setup);
    space();
    await waitFor('replies.length===' + expected.length);
    assert.deepEqual(await evaluate('replies.sort()'), expected, setup);
  }
  // The second click of a double click belongs to what opened the window.
  await evaluate('replies=[]');
  const box = await evaluate('(({x,y})=>({x:Math.round(x)+9,y:Math.round(y)+9}))(trust.getBoundingClientRect())');
  for (const [clickCount, expected] of [
    [2, ['DENIED', 'DENIED']],
    [1, ['DENIED', true]],
  ]) {
    await evaluate('replies=[]');
    for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, ...box, button: 'left', clickCount });
    await waitFor('replies.length===2');
    assert.deepEqual(await evaluate('replies.sort()'), expected, 'click ' + clickCount);
  }
  await evaluate("replies=[]; answer={id:'orders',trusted:false}; trust.click()");
  await waitFor('replies.length===2');
  assert.deepEqual(await evaluate('replies'), [true, true]);
  const given = { id: 'orders', trusted: true };
  const taken = { id: 'orders', trusted: false };
  assert.deepEqual(
    trackerCalls,
    [given, given, taken, taken].map((input) => ['repository.trust', input]),
  );
  // A merge counts for the branches that the window names beside the button.
  await evaluate("trust.closest('dialog').close(); merge.closest('dialog').showModal(); merge.focus()");
  await evaluate('replies=[]; merge.click()');
  await waitFor('replies.length===2');
  assert.deepEqual(await evaluate('replies'), ['DENIED', 'DENIED'], 'no real click');
  for (const [setup, expected] of [
    ["merges={id:'other',targets:{orders:'main'}}", ['DENIED', 'DENIED']],
    ["merges={id:'run',targets:{orders:'develop'}}", ['DENIED', 'DENIED']],
    ["merges={id:'run',targets:{orders:'main',other:'main'}}", ['DENIED', 'DENIED']],
    ["merges={id:'run',targets:{}}", ['DENIED', 'DENIED']],
    ["merges={id:'run',targets:{orders:'main',docs:'develop'}}; mode='delayed'", ['DENIED']],
    ["mode='direct'", ['DENIED', true]],
    ["merges={id:'run',targets:{docs:'develop'}}", ['DENIED', true]],
  ]) {
    await evaluate('replies=[];' + setup);
    space();
    await waitFor('replies.length===' + expected.length);
    assert.deepEqual(await evaluate('replies.sort()'), expected, setup);
  }
  assert.deepEqual(mergeCalls, [
    { id: 'run', targets: { orders: 'main', docs: 'develop' } },
    { id: 'run', targets: { docs: 'develop' } },
  ]);
  // A deletion always reaches the main process, which asks about one without a press.
  await evaluate("merge.closest('dialog').close(); erase.closest('dialog').showModal(); erase.focus()");
  await evaluate('replies=[]; erase.click()');
  await waitFor('replies.length===2');
  assert.deepEqual(await evaluate('replies'), [false, false], 'no real click');
  for (const [setup, expected] of [
    ["deletion={id:'other',revision:4}", [false, false]],
    ["deletion={id:'run',revision:4,unsaved:true}", [false, false]],
    ["deletion={id:'run',revision:4}; mode='delayed'", [false]],
    ["mode='direct'", [false, true]],
    ["erase.insertAdjacentHTML('beforebegin','<p id=unsaved-work>1 file</p>')", [false, true]],
    ["deletion={id:'run',revision:4,unsaved:true}", [false, true]],
  ]) {
    await evaluate('replies=[];' + setup);
    space();
    await waitFor('replies.length===' + expected.length);
    assert.deepEqual(await evaluate('replies.sort()'), expected, setup);
  }
  assert.deepEqual(
    deletions.filter(([, pressed]) => pressed).map(([input]) => input),
    [
      { id: 'run', revision: 4 },
      { id: 'run', revision: 4 },
      { id: 'run', revision: 4, unsaved: true },
    ],
  );
  assert.deepEqual(browserCalls, [
    ['excludeSite', { profile: 'example', domain: 'mail.example' }],
    ['profiles', {}],
    ['import', { profile: 'example' }],
    ['siteAllow', { origin: 'https://shop.example', runId: 'run' }],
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
