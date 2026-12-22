interface Core {
  call(method: string, input: object): Promise<unknown>;
}

/** One file more than a message can hold is enough for the core to refuse the choice. */
export const SENT_FILES = 11;
/** One folder more than a project can hold is enough for the page to refuse the last one. */
export const SENT_FOLDERS = 17;

/**
 * Keeps a genuine drop in the isolated preload. The page can spend it once, while it handles that drop, and never
 * names a file itself.
 */
export class FileDrop {
  private pending?: DragEvent;
  capture(event: DragEvent) {
    this.pending = event.isTrusted && event.dataTransfer?.files.length ? event : undefined;
  }
  take(most = SENT_FILES): readonly File[] {
    const event = this.pending;
    this.pending = undefined;
    if (!event?.dataTransfer || event.eventPhase === Event.NONE) return [];
    return Array.from(event.dataTransfer.files).slice(0, most);
  }
}

/** Something dragged out of another app may have no file on this computer. */
const onDisk = (paths: unknown): paths is string[] =>
  Array.isArray(paths) && paths.length > 0 && paths.every((path) => typeof path === 'string' && !!path);

/** Registers dropped files for a message. */
export async function addDropped(paths: unknown, files: unknown, valid: () => boolean, core: Core) {
  if (!valid() || !onDisk(paths)) throw new Error('DENIED');
  return core.call('context.pick', { paths, files });
}

/** Registers dropped folders one by one. The first that GateRook cannot use refuses the whole drop. */
export async function addFolders(
  paths: unknown,
  valid: () => boolean,
  add: (path: string) => Promise<unknown>,
) {
  if (!valid() || !onDisk(paths)) throw new Error('DENIED');
  const folders = [];
  for (const path of paths) folders.push(await add(path));
  return folders;
}
