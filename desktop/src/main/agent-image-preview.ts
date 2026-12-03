import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import type { GrantedPath } from '../shared/contract.ts';

const MIB = 1024 * 1024;

function rasterType(header: Buffer): string | undefined {
  if (header.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) return 'image/jpeg';
  const gif = header.toString('latin1', 0, 6);
  if (gif === 'GIF87a' || gif === 'GIF89a') return 'image/gif';
  if (header.toString('latin1', 0, 4) === 'RIFF' && header.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return undefined;
}

/** Read only the selected regular file, outside GateRook's private home, within the attachment byte limit. */
async function readRaster(selected: string, home: string, limit: number) {
  const chosen = await lstat(selected, { bigint: true });
  if (!chosen.isFile() || chosen.size < 12n || chosen.size > limit) return;
  const path = await realpath(selected);
  const fromHome = relative(home, path);
  if (!(fromHome === '..' || fromHome.startsWith('..' + sep) || isAbsolute(fromHome))) return;

  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || info.dev !== chosen.dev || info.ino !== chosen.ino || info.size !== chosen.size
        || await realpath(selected) !== path) return;
    const header = Buffer.alloc(12);
    if ((await file.read(header, 0, header.length, 0)).bytesRead !== header.length) return;
    const mimeType = rasterType(header);
    if (!mimeType) return;

    const bytes = Buffer.alloc(Number(info.size));
    header.copy(bytes);
    let offset = header.length;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) return;
      offset += bytesRead;
    }
    return { bytes, mimeType };
  } finally {
    await file.close();
  }
}

/** Only grants issued by the picker or trusted paste may reach here. Preview failures leave a usable file chip. */
export async function withAgentImagePreviews(files: readonly GrantedPath[], privateHome: string): Promise<readonly GrantedPath[]> {
  const home = await realpath(privateHome).catch(() => null);
  if (!home) return files;
  const result: GrantedPath[] = [];
  let remaining = 25 * MIB;
  for (const file of files) {
    const raster = await readRaster(file.display, home, Math.min(remaining, 10 * MIB)).catch(() => null);
    if (raster) {
      remaining -= raster.bytes.length;
      result.push({ ...file, preview: { mimeType: raster.mimeType, data: raster.bytes.toString('base64') } });
    } else {
      result.push(file);
    }
  }
  return result;
}
