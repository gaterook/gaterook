interface Core {
  call(method: string, input: object): Promise<unknown>;
}

/** One file more than a message can hold is enough for the core to refuse the choice. */
export const SENT_FILES = 11;

/**
 * Keeps a genuine drop in the isolated preload. The page can spend it once, while it handles that drop, and never
 * names a file itself.
 */
export class FileDrop {
  private pending?: DragEvent;
  capture(event: DragEvent) {
    this.pending = event.isTrusted && event.dataTransfer?.files.length ? event : undefined;
  }
  take(): readonly File[] {
    const event = this.pending;
    this.pending = undefined;
    if (!event?.dataTransfer || event.eventPhase === Event.NONE) return [];
    return Array.from(event.dataTransfer.files).slice(0, SENT_FILES);
  }
}

/** Registers dropped files for a message. Something dragged out of another app may have no file on this computer. */
export async function addDropped(paths: unknown, files: unknown, valid: () => boolean, core: Core) {
  const named = (path: unknown) => typeof path === 'string' && !!path;
  if (!valid() || !Array.isArray(paths) || !paths.length || !paths.every(named)) throw new Error('DENIED');
  return core.call('context.pick', { paths, files });
}
