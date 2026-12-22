import { Component, DestroyRef, computed, inject, input, output, signal } from '@angular/core';
import { Toasts } from '../kit/toast';
import { codeOf, request } from './client';
import { BusyButton } from './parts';

interface Remedy {
  readonly label: string;
  readonly method: 'program.install' | 'github.signin';
  readonly input: object;
  /** What to say once the person has it. */
  readonly done: string;
}
const signIn = { method: 'github.signin', input: {}, done: 'Signed in to GitHub' } as const;

/** What helps when an action lacks a program or a sign-in, by the code of its error. */
const remedies: ReadonlyMap<string, Remedy> = new Map([
  [
    'GIT_REQUIRED',
    {
      label: 'Download Git',
      method: 'program.install',
      input: { id: 'git' },
      done: 'Git is ready',
    },
  ],
  [
    'GITHUB_CLI_REQUIRED',
    {
      label: 'Download GitHub CLI',
      method: 'program.install',
      input: { id: 'gh' },
      done: 'GitHub CLI is ready',
    },
  ],
  ['GITHUB_SIGN_IN', { label: 'Sign in to GitHub', ...signIn }],
  ['GITHUB_ACCESS', { label: 'Use another account', ...signIn }],
]);
export const hasRemedy = (code: string) => remedies.has(code);

const downloads: ReadonlyMap<string, string> = new Map([
  ['INTEGRITY', 'The download was not the expected file, so GateRook removed it. Try again.'],
  ['UNAVAILABLE', 'The download did not finish. Check your connection, then try again.'],
  ['INCOMPATIBLE', 'There is no download for this computer. Install the program yourself.'],
]);
/** Why a program did not arrive. */
export const downloadProblem = (code: string) => downloads.get(code);

/** The button that gets what an action lacks. The system asks the person before anything happens. */
@Component({
  selector: 'gw-remedy',
  imports: [BusyButton],
  template: `@if (remedy(); as r) {
    <button type="button" class="gw-btn gw-btn--sm" [gwBusy]="busy()" (click)="apply(r)">
      {{ r.label }}
    </button>
    @if (error()) {
      <p class="gw-field__error" role="alert">{{ error() }}</p>
    }
  }`,
  host: { '[hidden]': '!remedy()' },
})
export class RemedyButton {
  readonly code = input('');
  /** The action can go on. */
  readonly done = output<void>();
  private readonly toasts = inject(Toasts);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly remedy = computed(() => remedies.get(this.code()));
  protected readonly busy = signal(false);
  protected readonly error = signal('');

  protected async apply({ method, input, done }: Remedy) {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    try {
      await request(method, input);
      this.toasts.report(done);
      // The person may have left the action that needed this.
      if (!this.destroyRef.destroyed) this.done.emit();
    } catch (e) {
      const code = codeOf(e);
      if (code === 'CANCELLED') return;
      const text = method === 'program.install' ? downloadProblem(code) : undefined;
      this.error.set(text ?? (e instanceof Error ? e.message : 'Unavailable. Try again.'));
    } finally {
      this.busy.set(false);
    }
  }
}
