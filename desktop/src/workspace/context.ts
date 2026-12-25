interface Core {
  call(method: string, input: object): Promise<unknown>;
}

/** Every AI app takes a picture of this size in bytes, and of so many pixels on each side. */
const PICTURE_BYTES = 5 << 20;
const PICTURE_SIDE = 8000;
/** So much of a picture fits into one message to the core. */
const PART = 512 << 10;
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

/** The fields that take files: the message box, the request for a ticket, and the title and the description of one. */
const TAKES_FILES = 'textarea#prompt, textarea#ticket-request, input#summary, textarea#description';

/**
 * Keeps the files of a genuine paste into one of these fields, on the same terms as a drop. The paste is prevented
 * here, which tells the page that there are files to ask for.
 */
export class FilePaste {
  private pending?: ClipboardEvent;
  private readonly pathOf: (file: File) => string;
  constructor(pathOf: (file: File) => string) {
    this.pathOf = pathOf;
  }
  capture(event: ClipboardEvent) {
    this.pending = undefined;
    const data = event.clipboardData;
    if (!event.isTrusted || !data?.files.length) return;
    if (!(event.target as Partial<Element> | null)?.matches?.(TAKES_FILES)) return;
    // Spreadsheets and word processors add a picture of the text that was copied. The person wants the text.
    if (data.getData('text/plain') && !Array.from(data.files).some(this.pathOf)) return;
    event.preventDefault();
    this.pending = event;
  }
  /** Files on this computer by their paths, and pictures that are in no file. */
  take() {
    const event = this.pending;
    this.pending = undefined;
    const paths: string[] = [];
    const pictures: File[] = [];
    if (!event?.clipboardData || event.eventPhase === Event.NONE) return { paths, pictures };
    for (const file of Array.from(event.clipboardData.files).slice(0, SENT_FILES)) {
      const path = this.pathOf(file);
      if (path) paths.push(path);
      else pictures.push(file);
    }
    return { paths, pictures };
  }
}

/** The bytes of a picture within the limits of the AI apps. A large screenshot becomes a JPEG. */
export async function fitted(picture: Blob): Promise<ArrayBuffer> {
  const image = await createImageBitmap(picture);
  try {
    const scale = Math.min(1, PICTURE_SIDE / Math.max(image.width, image.height));
    if (scale === 1 && picture.size <= PICTURE_BYTES) return await picture.arrayBuffer();
    const canvas = new OffscreenCanvas(
      Math.max(1, Math.round(image.width * scale)),
      Math.max(1, Math.round(image.height * scale)),
    );
    const draw = canvas.getContext('2d')!;
    // A JPEG has no transparency, and black would hide dark text.
    draw.fillStyle = 'white';
    draw.fillRect(0, 0, canvas.width, canvas.height);
    draw.drawImage(image, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.92, 0.8, 0.6]) {
      const smaller = await canvas.convertToBlob({ type: 'image/jpeg', quality });
      if (smaller.size <= PICTURE_BYTES) return await smaller.arrayBuffer();
    }
    throw new Error('LIMIT');
  } finally {
    image.close();
  }
}

/** Something dragged out of another app may have no file on this computer. */
const onDisk = (paths: unknown): paths is string[] =>
  Array.isArray(paths) && paths.length > 0 && paths.every((path) => typeof path === 'string' && !!path);

/** Registers dropped files for a message, or for a ticket. */
export async function addDropped(
  paths: unknown,
  files: unknown,
  ticket: unknown,
  valid: () => boolean,
  core: Core,
) {
  if (!valid() || !onDisk(paths)) throw new Error('DENIED');
  return core.call('context.pick', { paths, files, ticket: ticket === true });
}

/** Registers pasted files in the same way. The core gets a picture that is in no file part by part. */
export async function addPasted(
  paths: unknown,
  pictures: unknown,
  files: unknown,
  ticket: unknown,
  valid: () => boolean,
  core: Core,
) {
  if (
    !valid() ||
    !Array.isArray(paths) ||
    !Array.isArray(pictures) ||
    !Array.isArray(files) ||
    (paths.length ? !onDisk(paths) : !pictures.length) ||
    !pictures.every((picture) => picture instanceof ArrayBuffer && picture.byteLength > 0)
  )
    throw new Error('DENIED');
  if (files.length + pictures.length >= SENT_FILES) throw new Error('LIMIT');
  const added = [];
  for (const picture of pictures as ArrayBuffer[]) {
    if (picture.byteLength > PICTURE_BYTES) throw new Error('LIMIT');
    let id: unknown = '';
    for (let from = 0; from < picture.byteLength; from += PART) {
      const data = Buffer.from(picture, from, Math.min(PART, picture.byteLength - from)).toString('base64');
      id = await core.call('private.context.paste', { id, data, last: from + PART >= picture.byteLength });
    }
    added.push(id);
  }
  return core.call('context.pick', { paths, files: [...files, ...added], ticket: ticket === true });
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
