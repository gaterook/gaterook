import assert from 'node:assert/strict';
import { it } from 'node:test';
import { isAgentFilePaste, readPastedAttachments } from '../src/preload/pasted-attachments.ts';

const unexpected = (): never => assert.fail('Unexpected clipboard read or file grant');

it('accepts native screenshot and file pastes only in the New ticket AI and chat prompts', (t) => {
  class Textarea {
    id = '';
  }
  // The preload sees Chromium's isolated-world textarea constructor.
  Object.defineProperty(globalThis, 'HTMLTextAreaElement', { value: Textarea, configurable: true });
  t.after(() => { Reflect.deleteProperty(globalThis, 'HTMLTextAreaElement'); });
  const box = new Textarea();
  const accepts = (target: unknown, isTrusted = true, files: File[] = [new File(['log'], 'job.log')]) =>
    isAgentFilePaste({ target, isTrusted, clipboardData: { files } } as unknown as ClipboardEvent);
  const screenshot = new File(['bitmap'], 'image.png', { type: 'image/png' });
  for (const id of ['tk-reply-text', 'tk-new-text']) {
    box.id = id;
    assert.ok(accepts(box, true, [screenshot]), id);
    assert.ok(accepts(box));
    assert.equal(accepts(box, false), false);
    assert.equal(accepts(box, true, []), false);
    assert.equal(accepts({ id }), false);
  }
  // Overview's prompt (ov-new-text) left with its box: Overview shows Tasks, whose New ticket has the AI prompt.
  for (const id of ['ov-find', 'ov-new-text', 'tk-new-desc']) {
    box.id = id;
    assert.equal(accepts(box), false);
  }
});

it('reads a pathless PNG from the paste and requests grants only for backed files, in clipboard order', async () => {
  const image = new File(['bitmap'], 'image.png', { type: 'image/png' });
  const png = { clipboardPng: 'Yml0bWFw' };
  const file = { token: 'ft_one', display: '/chosen/photo.png' };
  const read = async (selected: File) => { assert.equal(selected, image); return png; };
  assert.deepEqual(await readPastedAttachments([image], read, unexpected), [png]);
  assert.deepEqual(await readPastedAttachments([image, file.display, image], read, async paths => {
    assert.deepEqual(paths, [file.display]);
    return [file];
  }), [png, file, png]);
});

it('checks clipboard count, type and size limits before reading any screenshot or granting a file', async () => {
  const image = new File(['pixel'], 'image.png', { type: 'image/png' });
  const tenMiB = new File([new Uint8Array(10 * 1024 * 1024)], 'image.png', { type: 'image/png' });
  for (const selection of [
    Array<File>(11).fill(image),
    ['/chosen/file', image, new File(['html'], 'image.png', { type: 'text/html' })],
    [new File([], 'image.png', { type: 'image/png' })],
    [new File([tenMiB, 'x'], 'image.png', { type: 'image/png' })],
    [tenMiB, tenMiB, tenMiB],
  ]) {
    await assert.rejects(readPastedAttachments(selection, unexpected, unexpected), /Paste /);
  }
});
