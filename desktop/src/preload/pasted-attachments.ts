import type { GrantedPath } from '../shared/contract.ts';

type Screenshot = { readonly clipboardPng: string };
export type PastedAttachment = GrantedPath | Screenshot;

/** Only chat and the AI prompts in Overview and New ticket can receive files from a user's paste. */
export function isAgentFilePaste(event: ClipboardEvent): boolean {
  const target = event.target;
  return event.isTrusted && target instanceof HTMLTextAreaElement
    && (target.id === 'tk-reply-text' || target.id === 'ov-new-text' || target.id === 'tk-new-text')
    && !!event.clipboardData?.files.length;
}

/** Electron supplies a path for a file on disk, and a pathless File for a clipboard bitmap. */
export async function readPastedAttachments(
  selection: readonly (string | File)[],
  readScreenshot: (file: File) => Promise<Screenshot>,
  grantFiles: (paths: readonly string[]) => Promise<readonly GrantedPath[]>,
): Promise<readonly PastedAttachment[]> {
  if (selection.length > 10) throw new Error('Paste at most 10 attachments at a time.');
  const pictures = selection.filter(item => typeof item !== 'string');
  if (pictures.some(file => file.type !== 'image/png')) {
    throw new Error('Paste a screenshot or copy a file from the file manager.');
  }
  const mib = 1024 * 1024;
  if (pictures.some(file => !file.size || file.size > 10 * mib)
      || pictures.reduce((total, file) => total + file.size, 0) > 25 * mib) {
    throw new Error('Paste screenshots up to 10 MiB each and 25 MiB in total.');
  }
  const images = await Promise.all(pictures.map(readScreenshot));
  const paths = selection.filter(item => typeof item === 'string');
  const grants = paths.length ? await grantFiles(paths) : [];
  let image = 0;
  let grant = 0;
  return selection.map(item => typeof item === 'string' ? grants[grant++]! : images[image++]!);
}
