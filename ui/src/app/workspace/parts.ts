import { Component, ElementRef, Injector, afterNextRender, computed, effect, inject, input } from '@angular/core';
import { Announcer } from '../kit/announcer';
import { GwIcon } from '../kit/icons';

/** The icon and tone of every run and task state. */
export const runStates: Readonly<Record<string, readonly [icon: string, tone: string]>> = {
  'Needs you': ['circle-help', 'warning'],
  Running: ['loader', 'info'],
  'In progress': ['circle-dot-dashed', 'info'],
  'In review': ['git-pull-request', 'brand'],
  Done: ['circle-check', 'success'],
  'To do': ['circle-dashed', 'muted'],
  Stopped: ['circle-pause', 'warning'],
  Failed: ['circle-alert', 'danger'],
  Interrupted: ['circle-pause', 'warning'],
  Merged: ['git-merge', 'success'],
};

/** The icon of a permission mode, by its name. */
export const modeIcon = (mode: string) => ({ Bypass: 'shield-off', Assist: 'radar' })[mode] ?? 'shield-check';

const agents = new Map([
  ['claude-desktop', 'Claude Desktop'],
  ['codex', 'Codex'],
  ['antigravity', 'Antigravity'],
  ['cursor', 'Cursor'],
  ['copilot', 'GitHub Copilot'],
]);

/** The app id of a run, which can also carry a display name with its account. */
export function agentID(value: string) {
  const name = value.split(' · ')[0];
  return [...agents].find(([id, label]) => id === name || label === name)?.[0] ?? name;
}
/** The place of an app in every list of apps. */
export const agentRank = (value: string) => [...agents.keys()].indexOf(agentID(value));
export function agentName(value: string) {
  const id = agentID(value);
  return agents.get(id) ?? id;
}

@Component({
  selector: 'gw-agent-mark',
  imports: [GwIcon],
  template: `@if (file(); as src) {
      <img alt="" [src]="src" />
    } @else {
      <svg lucideIcon="bot" class="gw-icon gw-icon--sm"></svg>
    }`,
  host: {
    'aria-hidden': 'true',
    class: 'studio-agent-logo gw-icon-tile gw-icon-tile--mark gw-icon-tile--sm',
  },
})
export class AgentMark {
  readonly agent = input.required<string>();
  protected readonly file = computed(() => {
    const id = agentID(this.agent());
    if (!agents.has(id)) return '';
    return 'assets/integrations/' + (id === 'copilot' ? 'github-copilot.svg' : id + '.png');
  });
}

/** Where work comes from. */
export const sources = {
  jira: { name: 'Jira', icon: 'layers', tone: 'info' },
  github: { name: 'GitHub', icon: 'circle-dot', tone: 'primary' },
  chat: { name: 'Quick chat', icon: 'message-square', tone: 'muted' },
  // The ticket system is not connected any more.
  task: { name: 'Task', icon: 'square-check', tone: 'muted' },
} as const;
export type Source = keyof typeof sources;

/** Tells a Jira ticket from a GitHub issue or a chat wherever only its key or title is shown. */
@Component({
  selector: 'gw-source-mark',
  imports: [GwIcon],
  template: `<svg class="gw-icon" [lucideIcon]="look().icon"></svg
    ><span class="gw-sr-only">{{ look().name }}</span>`,
  host: { '[class]': "'studio-meta gw-fg-' + look().tone", '[title]': 'look().name' },
})
export class SourceMark {
  readonly source = input.required<Source>();
  protected readonly look = computed(() => sources[this.source()]);
}

@Component({
  selector: 'gw-run-state',
  imports: [GwIcon],
  template: `@if (status() === 'Running') {
      <span class="gw-spinner gw-spinner--sm" aria-hidden="true"></span>
    } @else {
      <svg class="gw-icon gw-icon--sm" [lucideIcon]="look()[0]"></svg>
    }{{ status() }}`,
  host: { '[class]': "'studio-meta gw-text-small gw-fg-' + look()[1]" },
})
export class RunState {
  readonly status = input.required<string>();
  protected readonly look = computed(() => runStates[this.status()] ?? runStates['To do']);
}

/**
 * A button that shows its work beside its label. It keeps the focus, so its action has to ignore
 * another press in the meantime.
 */
@Component({
  selector: 'button[gwBusy]',
  preserveWhitespaces: false,
  template: `@if (gwBusy()) {
      <span class="gw-spinner gw-spinner--sm" aria-hidden="true"></span>
    }
    <ng-content />`,
  host: { '[attr.aria-busy]': "gwBusy() ? 'true' : null" },
})
export class BusyButton {
  readonly gwBusy = input.required<boolean>();
  constructor() {
    const announcer = inject(Announcer);
    effect(() => {
      if (this.gwBusy()) announcer.announce('Working…');
    });
  }
}

/**
 * A pressed button can be gone as soon as its work begins. The keyboard then goes on from the first of these places that
 * is there, or from the page, and not from the top of the window. The signal is about what changes the buttons.
 */
export function keepsFocus(news: () => unknown, places: string) {
  const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  const injector = inject(Injector);
  effect(() => {
    news();
    if (!host.contains(document.activeElement)) return;
    afterNextRender(
      () => {
        if (document.activeElement !== document.body) return;
        (host.querySelector<HTMLElement>(places) ?? document.querySelector<HTMLElement>('#main'))?.focus({ preventScroll: true });
      },
      { injector },
    );
  });
}

/** A press sooner than this after a button has changed was meant for what it said before. */
const MEANT_MS = 500;
/** Tells whether a press can be meant for what a button does now. The signal is about that. */
export function meantFor(action: () => unknown) {
  let turned = 0;
  effect(() => {
    action();
    turned = performance.now();
  });
  return () => performance.now() - turned >= MEANT_MS;
}

/**
 * Bars that hold the place of text on its way. The kit shows them only when the wait is long enough
 * to notice. Announce the wait once per region with a separate status.
 */
@Component({
  selector: 'gw-loading',
  template: `@for (line of bars(); track $index) {
    <span class="gw-skeleton gw-skeleton--text" [style.width]="width() || null"></span>
  }`,
  host: {
    'aria-hidden': 'true',
    class: 'studio-loading',
    '[class.gw-text-body-read]': '!width()',
  },
})
export class Loading {
  readonly lines = input(1);
  /** One bar of this width instead of full lines. */
  readonly width = input('');
  protected readonly bars = computed(() => Array.from({ length: this.width() ? 1 : this.lines() }));
}
