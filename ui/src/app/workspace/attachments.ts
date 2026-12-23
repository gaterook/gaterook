import { codeOf, request } from './client';
import type { Attachment } from './model';

/** The core takes no more in one message. */
export const MOST_FILES = 10;

/** The files of the message with clear names, and the ones that the core did not take. */
interface Choice {
  readonly files: readonly Attachment[];
  readonly refused: readonly { readonly name: string; readonly problem: string }[];
}

const REFUSALS: Readonly<Record<string, (names: string) => string>> = {
  added: () => 'Files that are already added were skipped.',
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
export const TOO_MANY = `Choose fewer files. Each message can include up to ${MOST_FILES} files with 96 KB of text and 15 MB of pictures.`;

/**
 * Asks the desktop for the files that the person picks, drops or pastes. The answer has all files
 * of the message, the known ones first, and says what could not be added. The desktop hands dropped
 * and pasted files over only during their own event, so the call must come from its handler.
 */
export async function takeFiles(
  method: 'context.pick' | 'context.drop' | 'context.paste',
  known: readonly Attachment[],
): Promise<{ readonly files: readonly Attachment[]; readonly error: string }> {
  try {
    const choice = await request<Choice>(method, { files: known.map((file) => file.id) });
    const named = new Map(choice.files.map((file) => [file.id, file]));
    const kept = known.map((file) => named.get(file.id) ?? file);
    const fresh = choice.files.filter((file) => !known.some(({ id }) => id === file.id));
    return { files: [...kept, ...fresh], error: refusal(choice.refused) };
  } catch (e) {
    const code = codeOf(e);
    const error = code === 'LIMIT' ? TOO_MANY : FAILURES[code];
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
