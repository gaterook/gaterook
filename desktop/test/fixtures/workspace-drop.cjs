// Loaded only by the opt-in renderer test. The dropped files belong to the test, and no core reads them.
const assert = require('node:assert/strict');
const { app, BrowserWindow, ipcMain } = require('electron');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const home = process.env.HOME;
app.setName('GateRook Drop Test');
app.setPath('userData', join(home, 'test-window'));
app.enableSandbox();
app.dock?.hide();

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
  let calls = [];
  ipcMain.handle('workspace:context-drop', (event, paths, files) => {
    assert.equal(event.senderFrame, wc.mainFrame);
    assert.deepEqual(files, ['earlier']);
    calls.push(paths);
    return { value: true };
  });
  let folders = [];
  ipcMain.handle('workspace:drop', (event, paths) => {
    assert.equal(event.senderFrame, wc.mainFrame);
    folders.push(paths);
    return { value: [] };
  });
  const page = `<!doctype html>
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-fixture'">
    <p>Drop files here</p>
    <script nonce="fixture">
      let delayed=false,method='context.drop';
      const attach=()=>window.workspace[method]({files:['earlier'],file:new File([],'named by the page')});
      document.ondragover=(e)=>e.preventDefault();
      document.ondrop=(e)=>{
        e.preventDefault();
        if(delayed)setTimeout(attach,0);
        else { attach();attach(); }
      };
      function forge(){
        const dataTransfer=new DataTransfer();
        dataTransfer.items.add(new File(['text'],'forged.md'));
        document.body.dispatchEvent(new DragEvent('drop',{dataTransfer,bubbles:true,cancelable:true}));
      }
    </script>`;
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(page));
  const files = ['notes.md', 'trace.log'].map((name) => join(home, name));
  for (const file of files) writeFileSync(file, 'text');
  wc.debugger.attach('1.3');
  const drop = async () => {
    const data = { items: [], files, dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver', 'drop'])
      await wc.debugger.sendCommand('Input.dispatchDragEvent', { type, x: 40, y: 40, data });
  };
  const received = async (count) => {
    for (let n = 0; n < 100 && calls.length < count; n++) await delay(20);
    const all = calls;
    calls = [];
    return all;
  };

  await wc.executeJavaScript('forge()');
  assert.deepEqual(await received(2), [[], []]);
  await drop();
  assert.deepEqual(await received(2), [files, []]);
  await wc.executeJavaScript('delayed=true');
  await drop();
  assert.deepEqual(await received(1), [[]]);
  // Folders arrive the same way, and never by the choice of the page.
  await wc.executeJavaScript("delayed=false;method='repository.drop';forge()");
  await drop();
  for (let n = 0; n < 100 && folders.length < 4; n++) await delay(20);
  assert.deepEqual(folders, [[], [], files, []]);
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
