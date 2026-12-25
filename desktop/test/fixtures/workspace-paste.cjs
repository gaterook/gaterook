// Loaded only by the opt-in renderer test. It writes to the clipboard, and no core reads the files.
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const {
  app,
  BrowserWindow,
  clipboard,
  ClipboardItem,
  ipcMain,
  nativeImage,
} = require('electron');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { pathToFileURL } = require('node:url');
const home = process.env.HOME;
app.setName('GateRook Paste Test');
app.setPath('userData', join(home, 'test-window'));
app.enableSandbox();
app.dock?.hide();

const noise = (side) =>
  nativeImage.createFromBitmap(
    randomBytes(side * side * 4).map((value, i) => (i % 4 === 3 ? 255 : value)),
    { width: side, height: side },
  );
const copy = (items) => clipboard.write([new ClipboardItem(items)]);
const bitmap = (image) => ({ 'image/png': new Blob([image.toPNG()], { type: 'image/png' }) });
const png = (data) => Buffer.from(data).subarray(1, 4).toString() === 'PNG';

async function exercise() {
  const win = new BrowserWindow({
    width: 400,
    height: 200,
    webPreferences: {
      sandbox: true,
      nodeIntegration: false,
      contextIsolation: true,
      preload: join(home, 'preload.cjs'),
    },
  });
  const wc = win.webContents;
  let calls = [];
  ipcMain.handle('workspace:context-paste', (event, paths, pictures, files) => {
    assert.equal(event.senderFrame, wc.mainFrame);
    assert.deepEqual(files, ['earlier']);
    calls.push({ paths, pictures });
    return { value: true };
  });
  const page = `<!doctype html>
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-fixture'">
    <textarea id="prompt"></textarea><textarea id="ticket-request"></textarea>
    <textarea id="description"></textarea><textarea id="other"></textarea>
    <script nonce="fixture">
      let delayed=false;
      const prevented=[];
      const attach=()=>window.workspace['context.paste']({files:['earlier'],paths:['/named/by/the/page']});
      document.addEventListener('paste',(e)=>{
        prevented.push(e.defaultPrevented);
        if(delayed)setTimeout(attach,0);
        else { attach();attach(); }
      });
      function forge(){
        const clipboardData=new DataTransfer();
        clipboardData.items.add(new File(['text'],'forged.md'));
        document.querySelector('#prompt').dispatchEvent(new ClipboardEvent('paste',{clipboardData,bubbles:true,cancelable:true}));
      }
      function start(id){document.querySelector('#prompt').value='';prevented.length=0;document.getElementById(id).focus();}
    </script>`;
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(page));
  win.focus();
  wc.focus();
  const run = (code) => wc.executeJavaScript(code, true);
  const paste = async (count, into = 'prompt') => {
    calls = [];
    await run(`start('${into}')`);
    wc.paste();
    for (let n = 0; n < 500 && calls.length < count; n++) await delay(20);
    const [prevented, text] = await run('[prevented,document.querySelector("#prompt").value]');
    return { calls, prevented, text };
  };
  const nothing = { paths: [], pictures: [] };

  await run('forge()');
  for (let n = 0; n < 100 && calls.length < 2; n++) await delay(20);
  assert.deepEqual(calls, [nothing, nothing]);

  // A screenshot is in no file.
  const small = noise(20);
  await copy(bitmap(small));
  let got = await paste(2);
  assert.deepEqual(got.prevented, [true]);
  const [first, second] = got.calls.toSorted((a, b) => b.pictures.length - a.pictures.length);
  assert.deepEqual(second, nothing);
  assert.deepEqual(first.paths, []);
  assert.equal(first.pictures.length, 1);
  assert(png(first.pictures[0]));
  assert.deepEqual(nativeImage.createFromBuffer(Buffer.from(first.pictures[0])).getSize(), {
    width: 20,
    height: 20,
  });

  // The request for a ticket and its description take it as well.
  for (const field of ['ticket-request', 'description']) {
    got = await paste(2, field);
    assert.deepEqual(got.prevented, [true], field);
    assert.equal(got.calls.filter(({ pictures }) => pictures.length).length, 1, field);
  }

  // One that no AI app would take arrives as a smaller file of the same size in pixels.
  const large = noise(1600);
  assert(large.toPNG().length > 5 << 20);
  await copy(bitmap(large));
  got = await paste(2);
  const picture = Buffer.from(got.calls.find(({ pictures }) => pictures.length).pictures[0]);
  assert(!png(picture) && picture.length <= 5 << 20, 'bytes: ' + picture.length);
  assert.deepEqual(nativeImage.createFromBuffer(picture).getSize(), { width: 1600, height: 1600 });

  // Another field, a late request and copied cells of a spreadsheet get no files.
  await copy(bitmap(small));
  got = await paste(2, 'other');
  assert.deepEqual([got.prevented, got.calls], [[false], [nothing, nothing]]);
  await run('delayed=true');
  got = await paste(1);
  assert.deepEqual([got.prevented, got.calls], [[true], [nothing]]);
  await run('delayed=false');
  await copy({ 'text/plain': 'Total 12', ...bitmap(small) });
  got = await paste(2);
  assert.deepEqual([got.prevented, got.calls, got.text], [[false], [nothing, nothing], 'Total 12']);

  if (process.platform === 'linux') {
    const files = ['notes.md', 'trace.log'].map((name) => join(home, name));
    for (const file of files) writeFileSync(file, 'text');
    const list = files.map((file) => pathToFileURL(file).href).join('\r\n');
    await copy({ 'text/uri-list': new Blob([list], { type: 'text/uri-list' }) });
    got = await paste(2);
    assert.deepEqual([got.prevented, got.text], [[true], '']);
    assert.deepEqual(
      got.calls.toSorted((a, b) => b.paths.length - a.paths.length),
      [{ paths: files, pictures: [] }, nothing],
    );
  }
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
