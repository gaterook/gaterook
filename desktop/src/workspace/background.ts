// GateRook goes on without its window while Assist is on. What the menu bar shows then, and when the computer may not
// fall asleep, is decided here. The system does the rest.
interface AtWork {
  readonly mode: string;
  readonly status?: string;
  readonly kind?: string;
}
export interface MenuRow {
  readonly label?: string;
  readonly act?: 'open' | 'off' | 'quit';
  readonly line?: true;
}
/** What the system does for work in the background. */
export interface BackgroundDesk {
  /** Shows the icon with this menu, or takes it away. */
  readonly menu: (rows: readonly MenuRow[] | undefined, words: string) => void;
  /** Keeps the computer awake, or lets it sleep. */
  readonly awake: (on: boolean) => void;
  /** Whether it runs on battery. Then nothing keeps it awake. */
  readonly battery: () => boolean;
}

/** Tells whether GateRook goes on once its window is closed. */
export class Background {
  private settings: { on: boolean; level: string } = { on: false, level: '' };
  private busy = 0;
  private shown = '';
  private awake = false;
  private hidden = false;
  private readonly desk: BackgroundDesk;

  constructor(desk: BackgroundDesk) {
    this.desk = desk;
  }

  /** A closed window ends GateRook as long as Assist is off. */
  get stays() {
    return this.settings.on;
  }
  /** What the core has answered about Assist. Another answer, such as the picture of an idea, says nothing about it. */
  settle(view: unknown) {
    const { on, level } = (view ?? { on: false }) as { on?: unknown; level?: unknown };
    if (typeof on !== 'boolean') return;
    this.settings = { on, level: typeof level === 'string' ? level : '' };
    this.draw();
  }
  /** The runs as the core had them last. */
  follow(runs: readonly AtWork[]) {
    this.busy = runs.filter(({ mode, status, kind }) => status === 'Running' && (mode === 'assist' || !!kind)).length;
    this.draw();
  }
  /** The window is closed, or there again. */
  hide(hidden: boolean) {
    this.hidden = hidden;
    this.draw();
  }
  private draw() {
    const { on, level } = this.settings;
    const name = level === 'autopilot' ? 'Autopilot' : 'Assist';
    const words = this.busy ? `${name} works on ${this.busy} ${this.busy === 1 ? 'task' : 'tasks'}` : name + ' is on';
    // With its window, GateRook says the same in the title bar.
    const now = on && this.hidden ? words : '';
    if (now !== this.shown) {
      this.shown = now;
      this.desk.menu(
        now ? [{ label: words }, { line: true }, { label: 'Open GateRook', act: 'open' }, { label: 'Turn off Assist', act: 'off' }, { line: true }, { label: 'Quit GateRook', act: 'quit' }] : undefined,
        words,
      );
    }
    const awake = on && this.busy > 0 && !this.desk.battery();
    if (awake !== this.awake) this.desk.awake((this.awake = awake));
  }
}
