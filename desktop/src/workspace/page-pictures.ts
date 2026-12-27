// When the conversation gets a new picture of the page that its agent works on. A picture is taken only while the card
// with it is in sight, and it goes to that conversation alone. The last one of each run stays in memory, never on disk.

/** A page can need some time to show what a step of the agent has changed. */
const SETTLES = 5000;

export interface PageCamera {
  /** Takes a picture of the page on the card of this run. Nothing if that page is not drawn now. */
  readonly take: (run: string) => Promise<string | undefined>;
  /** Sends a picture to the conversation. */
  readonly tell: (run: string, picture: string) => void;
}
export interface Look {
  readonly run: string;
  /** The agent is at work, so the page can go on to change. */
  readonly live: boolean;
  /** The least time between two pictures. */
  readonly rest: number;
}

export class PagePictures {
  private readonly camera: PageCamera;
  private readonly kept = new Map<string, string>();
  /** The runs whose page has changed since their last picture. */
  private readonly changed = new Set<string>();
  private look?: Look;
  private timer?: NodeJS.Timeout;
  private taken = 0;
  private until = 0;
  /** Goes up when a picture that is on its way does not count any more. */
  private epoch = 0;

  constructor(camera: PageCamera) {
    this.camera = camera;
  }

  /** The card of this run is in sight. It gets the last picture, and a new one if the page has changed since. */
  watch(look: Look): void {
    const again = this.look?.run === look.run;
    // The run of a card that stays in sight has stopped, or another card has come.
    if (!again || !look.live) this.halt();
    this.look = look;
    const last = this.kept.get(look.run);
    if (last && !again) this.camera.tell(look.run, last);
    if (!last || (this.changed.has(look.run) && (look.live || !again))) this.plan();
  }

  /** No card is in sight. */
  away(): void {
    this.look = undefined;
    this.halt();
  }

  /** The agent takes a step, or the page goes on by itself. */
  change(run: string): void {
    this.changed.add(run);
    if (this.look?.run !== run || !this.look.live) return;
    this.until = Date.now() + SETTLES;
    this.plan();
  }

  /** The agent may not use the page any more. The card keeps the picture that it has. */
  still(run: string): void {
    this.changed.delete(run);
    if (this.look?.run === run) this.halt();
  }

  /** Keeps a picture that was taken as the person left the page. */
  keep(run: string, picture: string): void {
    this.changed.delete(run);
    this.kept.set(run, picture);
    if (this.look?.run === run) this.camera.tell(run, picture);
  }

  /** The page is gone, or the card shows another one. */
  forget(run: string): void {
    this.still(run);
    this.kept.delete(run);
  }

  private halt(): void {
    this.epoch++;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.until = 0;
  }

  private plan(): void {
    if (this.timer || !this.look) return;
    this.timer = setTimeout(() => void this.next(), Math.max(0, this.taken + this.look.rest - Date.now()));
    this.timer.unref();
  }

  private async next(): Promise<void> {
    const { look, epoch } = this;
    if (!look) return;
    const { run } = look;
    this.taken = Date.now();
    this.changed.delete(run);
    const picture = await this.camera.take(run).catch(() => undefined);
    if (epoch !== this.epoch) return;
    this.timer = undefined;
    if (picture && picture !== this.kept.get(run)) {
      this.kept.set(run, picture);
      this.camera.tell(run, picture);
    }
    if (this.look?.live && (Date.now() < this.until || this.changed.has(run))) this.plan();
  }
}
