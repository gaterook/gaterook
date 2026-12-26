// Loaded only by the opt-in window test. An agent clicks in the window of a second copy, which never gets the keyboard.
const assert = require('node:assert/strict');
const { app, BrowserWindow, ipcMain } = require('electron');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const home = process.env.HOME;
const { openBehind, takeClicks } = require(join(home, 'second-copy.cjs'));
app.setName('GateRook Second Copy Test');
app.setPath('userData', join(home, 'test-window'));
app.enableSandbox();

async function exercise() {
  const win = new BrowserWindow({ width: 400, height: 300, show: false, webPreferences: { sandbox: true, preload: join(home, 'preload.cjs') } });
  const wc = win.webContents;
  const taken = [];
  // The window asks this before it lets anything count that only the person may decide.
  ipcMain.handle('workspace:review-allow', (_event, input) => {
    taken.push([input, win.isFocused() || wc.isFocused()]);
    return { value: true };
  });
  await wc.loadURL('data:text/html,' + encodeURIComponent(`<!doctype html>
    <dialog open><div id="merge-targets"><p data-merge-folder="orders" data-merge-target="main">main</p></div>
      <button data-merge-run="run" style="position:fixed;inset:0">Merge</button></dialog>
    <script>
      const replies = [];
      document.querySelector('button').onclick = () =>
        window.workspace['review.allow']({ id: 'run', targets: { orders: 'main' } }).then((r) => replies.push(r.error ?? r.value));
    </script>`));
  openBehind(win, { x: 40, y: 80, width: 400, height: 300 });
  const click = async (count) => {
    for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, x: 90, y: 90, button: 'left', clickCount: 1 });
    for (let n = 0; n < 100 && (await wc.executeJavaScript('replies.length')) < count; n++) await delay(20);
    return wc.executeJavaScript('replies');
  };
  assert.deepEqual(await click(1), ['DENIED']);
  await takeClicks(wc);
  assert.deepEqual(await click(2), ['DENIED', true]);
  // A page that loads again still takes them.
  wc.reload();
  await new Promise((done) => wc.once('did-finish-load', done));
  assert.deepEqual(await click(1), [true]);
  const allowed = [{ id: 'run', targets: { orders: 'main' } }, false];
  assert.deepEqual(taken, [allowed, allowed]);
  assert(win.isVisible());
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
