// Which notices of the system the page may show, and when. The page knows what has happened and finds the words. It
// names a run, and a press on the notice leads back to it.

const [TITLE, BODY] = [120, 200];

export interface Notice {
  readonly run: string;
  readonly title: string;
  readonly body: string;
}
/** One line without anything that a notice cannot show. */
function line(value: unknown, most: number): string {
  if (typeof value !== 'string') return '';
  const text = value.replace(/[\p{C}\s]+/gu, ' ').trim();
  return text.length > most ? text.slice(0, most - 1).trimEnd() + '…' : text;
}
/** One line each for the task and the news, about a run that exists. */
export function noticeOf(input: unknown, hasRun: (id: string) => boolean): Notice | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const { run, title, body } = input as Record<string, unknown>;
  if (typeof run !== 'string' || !hasRun(run)) return undefined;
  const notice = { run, title: line(title, TITLE), body: line(body, BODY) };
  return notice.title && notice.body ? notice : undefined;
}

/** What the system does for the notices. */
export interface Desk {
  /** The window is in front, so its lists say everything already. */
  readonly focused: () => boolean;
  readonly show: (notice: Notice, pressed: () => void) => { close: () => void };
  /** Brings the window to the front with this run. */
  readonly open: (run: string) => void;
  readonly badge: (count: number) => void;
}
export class Notices {
  private readonly shown = new Map<string, { close: () => void }>();
  private readonly desk: Desk;
  private readonly hasRun: (id: string) => boolean;

  constructor(desk: Desk, hasRun: (id: string) => boolean) {
    this.desk = desk;
    this.hasRun = hasRun;
  }
  /** A run has one notice, about the last thing that happened to it. */
  show(input: unknown): void {
    const notice = noticeOf(input, this.hasRun);
    if (!notice || this.desk.focused()) return;
    const { run } = notice;
    this.shown.get(run)?.close();
    const pressed = () => {
      this.shown.delete(run);
      this.desk.open(run);
    };
    this.shown.set(run, this.desk.show(notice, pressed));
  }
  /** How many tasks and chats wait for the person. */
  count(input: unknown): void {
    if (Number.isSafeInteger(input) && Number(input) >= 0) this.desk.badge(Number(input));
  }
  /** The person is back in the window, where everything stands. */
  clear(): void {
    for (const notice of this.shown.values()) notice.close();
    this.shown.clear();
  }
}
