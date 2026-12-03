import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import { withAgentImagePreviews } from '../src/main/agent-image-preview.ts';
import { tempDir } from './helpers.ts';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1GUAAAAASUVORK5CYII=', 'base64');
const grant = (path: string) => ({ token: 'ft_chosen', display: path });

it('returns the selected raster bytes, detects formats from their contents and skips other file types', async () => {
  const t = tempDir('agent-image-preview');
  try {
    const home = join(t.dir, 'private');
    mkdirSync(home);
    const files = [
      { name: 'picture', bytes: png, mime: 'image/png' },
      { name: 'jpeg.bin', bytes: Buffer.from('ffd8ffe000104a4649460001', 'hex'), mime: 'image/jpeg' },
      { name: 'animation', bytes: Buffer.from('GIF89a123456'), mime: 'image/gif' },
      { name: 'picture.webp', bytes: Buffer.from('RIFF1234WEBP'), mime: 'image/webp' },
      { name: 'fake.png', bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') },
    ];
    const selected = files.map(({name, bytes}) => {
      const file = join(t.dir, name);
      writeFileSync(file, bytes);
      return grant(file);
    });
    const result = await withAgentImagePreviews(selected, home);
    assert.deepEqual(result, selected.map((file, i) => {
      const { mime, bytes } = files[i]!;
      return mime ? { ...file, preview: { mimeType: mime, data: bytes.toString('base64') } } : file;
    }));
  } finally { t.remove(); }
});

it('keeps missing, oversized and GateRook-private files out of the renderer', async () => {
  const t = tempDir('agent-image-preview');
  try {
    const home = join(t.dir, 'private');
    mkdirSync(home);
    const hidden = join(home, 'picture.png');
    const large = join(t.dir, 'large.png');
    writeFileSync(hidden, png);
    writeFileSync(large, png);
    truncateSync(large, 10 * 1024 * 1024 + 1);
    const selected = [grant(hidden), grant(large), grant(join(t.dir, 'missing'))];
    if (process.platform !== 'win32') {
      const alias = join(t.dir, 'alias');
      const link = join(t.dir, 'link.png');
      symlinkSync(home, alias, 'dir');
      symlinkSync(hidden, link);
      selected.push(grant(join(alias, 'picture.png')), grant(link));
    }
    assert.deepEqual(await withAgentImagePreviews(selected, home), selected);
    assert.deepEqual(await withAgentImagePreviews([grant(hidden)], join(t.dir, 'unavailable-home')), [grant(hidden)]);
  } finally { t.remove(); }
});
