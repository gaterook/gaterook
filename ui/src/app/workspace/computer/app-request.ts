import {
  Component,
  DestroyRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { GwIcon } from '../../kit/icons';
import type { AppAsked, Question } from '../model';
import { BusyButton } from '../parts';
import { computer, levelWords, missingPermissions, type Permissions } from './computer';

/** The desktop takes no answer in the first moment, because the click can be meant for what was there before. */
const REST_MS = 750;

/**
 * An agent asks for apps of this computer. The desktop passes on only a real press on one of these buttons, and the
 * core knows which apps the question is about.
 */
@Component({
  selector: 'gw-app-request',
  imports: [BusyButton, GwIcon],
  templateUrl: './app-request.html',
  host: {
    class: 'gw-card studio-question',
    id: 'app-access',
    role: 'region',
    'aria-labelledby': 'agent-question',
    '(window:focus)': 'check()',
  },
})
export class AppRequest {
  readonly question = input.required<Question>();
  readonly runId = input.required<string>();
  /** The name of the AI app that asks. */
  readonly agent = input.required<string>();
  /** The answer has reached the agent. */
  readonly answered = output<void>();
  /** The card is on the page, or says more than before. */
  readonly grown = output<void>();

  protected readonly levels = levelWords;
  protected readonly problem = signal('');
  protected readonly reviewing = signal(false);
  private readonly sending = signal(false);
  private readonly fresh = signal(true);
  private readonly permissions = signal<Permissions | undefined>(undefined);
  protected readonly resting = computed(() => this.sending() || this.fresh());
  /** The agent asks for this GateRook, which needs nothing of macOS. */
  protected readonly page = computed(() => !!this.question().apps?.some((app) => app.page));
  protected readonly missing = computed(() => {
    const permissions = this.permissions();
    return permissions && !this.page() ? missingPermissions(permissions) : '';
  });
  protected readonly names = computed(() => {
    const kind = ({ copy, page }: AppAsked) => (copy ? 'a second copy of ' : page ? 'this ' : '');
    const names = (this.question().apps ?? []).map((app) => kind(app) + app.name);
    return names.length > 2 ? names.length + ' apps' : names.join(' and ');
  });
  private readonly key = computed(() => this.runId() + ' ' + this.question().id);
  private alive = true;

  constructor() {
    const injector = inject(Injector);
    effect(() => {
      this.missing();
      afterNextRender(() => this.grown.emit(), { injector });
    });
    let timer = 0;
    effect(() => {
      this.key();
      untracked(() => {
        this.fresh.set(true);
        this.problem.set('');
        clearTimeout(timer);
        void this.check();
        timer = window.setTimeout(() => this.fresh.set(false), REST_MS);
      });
    });
    inject(DestroyRef).onDestroy(() => {
      this.alive = false;
      clearTimeout(timer);
    });
  }

  /** Says what the level alone does not tell. */
  protected note({ kind }: AppAsked) {
    const notes: Record<string, string> = {
      agents: `It acts with your accounts, and ${this.agent()} can give it orders`,
      browser: 'Web pages have the browser of this run',
      commands: 'It runs commands, so nothing is typed there',
      computers: 'It leads to other computers',
      files: 'It can move and delete your files',
      money: 'It moves money',
      settings: 'Changes to this computer stay with you',
    };
    return kind ? notes[kind] : undefined;
  }

  /** Tells the desktop that the question is on screen, and asks what macOS allows now. */
  protected async check() {
    const key = this.key();
    try {
      const permissions = await computer<Permissions>('question', { runId: this.runId(), question: this.question().id });
      if (this.alive && key === this.key()) this.permissions.set(permissions);
    } catch {
      if (this.alive && key === this.key()) this.problem.set('Open this conversation in the GateRook desktop app to answer.');
    }
  }
  protected async review() {
    if (this.reviewing()) return;
    this.reviewing.set(true);
    this.problem.set('');
    try {
      this.permissions.set(await computer<Permissions>('permissions'));
    } catch (e) {
      if ((e as { code?: string }).code !== 'BUSY') this.problem.set('Open Privacy & Security in System Settings to change this.');
    } finally {
      if (this.alive) this.reviewing.set(false);
    }
  }
  protected async answer(choice: 'deny' | 'run' | 'always') {
    if (this.resting()) return;
    const key = this.key();
    // Only the press itself can answer. Nothing may come before this call.
    const reply = computer('answer', { runId: this.runId(), question: this.question().id, choice });
    this.sending.set(true);
    this.problem.set('');
    try {
      await reply;
      if (this.alive && key === this.key()) this.answered.emit();
    } catch (e) {
      if (!this.alive || key !== this.key()) return;
      this.sending.set(false);
      const code = (e as { code?: string }).code;
      this.problem.set(
        code === 'STALE' ? 'The agent no longer waits for this answer.' : 'Your answer did not reach the agent. Try again.',
      );
    }
  }
}
