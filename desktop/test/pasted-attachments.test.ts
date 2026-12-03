import assert from 'node:assert/strict';
import { it } from 'node:test';
import { readPastedAttachments } from '../src/preload/pasted-attachments.ts';

const unexpected = (): never => assert.fail('Unexpected clipboard read or file grant');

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
