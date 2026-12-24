import { codeOf, request } from './client';
import type { Attachment } from './model';

/** The core takes no more in one message. */
export const MOST_FILES = 10;

/** What one message can hold of texts and of pictures, in bytes. */
const MOST_TEXT = 96 << 10;
const MOST_PICTURES = 15 << 20;

/** The files of the message with clear names, and the ones that the core did not take. */
interface Choice {
  readonly files: readonly Attachment[];
  readonly refused: readonly { readonly name: string; readonly problem: string }[];
}

const REFUSALS: Readonly<Record<string, (names: string) => string>> = {
  added: () => 'Files that are already added were skipped.',
  huge: (names) => `Each file can have up to 100 MB. Skipped ${names}.`,
  binary: (names) =>
    `Only UTF-8 text files and PNG, JPEG, GIF or WebP pictures can be added. Skipped ${names}.`,
  large: (names) => `Each text file can have up to 64 KB. Skipped ${names}.`,
  link: (names) => `Links can’t be added. Choose the original file instead of ${names}.`,
  picture: (names) =>
    `Each picture can have up to 5 MB and 8,000 pixels on a side. Skipped ${names}.`,
  unreadable: (names) => `Couldn’t read ${names}.`,
};
const FAILURES: Readonly<Record<string, string>> = {
  CANCELLED: '',
  DENIED: 'Couldn’t read these files. Save them on this computer, then add them again.',
};
const TOO_MANY_HERE = `Choose fewer files. A ticket takes up to ${MOST_FILES} at a time.`;
export const TOO_MANY = `Choose fewer files. Each message can include up to ${MOST_FILES} files with 96 KB of text and 15 MB of pictures.`;

/**
 * Asks the desktop for the files that the person picks, drops or pastes. The answer has all files
 * of the message, the known ones first, and says what could not be added. The desktop hands dropped
 * and pasted files over only during their own event, so the call must come from its handler. A ticket
 * takes files of every kind.
 */
export async function takeFiles(
  method: 'context.pick' | 'context.drop' | 'context.paste',
  known: readonly Attachment[],
  ticket = false,
): Promise<{ readonly files: readonly Attachment[]; readonly error: string }> {
  try {
    const choice = await request<Choice>(method, {
      files: known.map((file) => file.id),
      ...(ticket ? { ticket } : {}),
    });
    const named = new Map(choice.files.map((file) => [file.id, file]));
    const kept = known.map((file) => named.get(file.id) ?? file);
    const fresh = choice.files.filter((file) => !known.some(({ id }) => id === file.id));
    return { files: [...kept, ...fresh], error: refusal(choice.refused) };
  } catch (e) {
    const code = codeOf(e);
    const error = code === 'LIMIT' ? (ticket ? TOO_MANY_HERE : TOO_MANY) : FAILURES[code];
    return { files: known, error: error ?? (e instanceof Error ? e.message : '') };
  }
}

/** One sentence for each reason. */
function refusal(refused: Choice['refused']) {
  return [...new Set(refused.map((file) => file.problem))]
    .map((problem) => {
      const names = refused.filter((file) => file.problem === problem).map((file) => file.name);
      return (REFUSALS[problem] ?? REFUSALS['unreadable'])(names.join(', '));
    })
    .join(' ');
}

/** As many of these files as one message can hold. The others are in the ticket. */
export function forMessage(files: readonly Attachment[]) {
  let text = MOST_TEXT;
  let pictures = MOST_PICTURES;
  return files.filter(({ size, picture, ticketOnly }) => {
    if (ticketOnly || size > (picture ? pictures : text)) return false;
    if (picture) pictures -= size;
    else text -= size;
    return true;
  });
}
