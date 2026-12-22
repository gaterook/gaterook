import { Component, computed, input } from '@angular/core';
import { GwIcon } from '../kit/icons';

/** The icon and tone of every run and task state. */
export const runStates: Readonly<Record<string, readonly [icon: string, tone: string]>> = {
  'Needs you': ['circle-help', 'warning'],
  Running: ['loader', 'info'],
  'In review': ['git-pull-request', 'brand'],
  Done: ['circle-check', 'success'],
  'To do': ['circle-dashed', 'muted'],
  Stopped: ['circle-stop', 'muted'],
  Failed: ['circle-alert', 'danger'],
  Interrupted: ['circle-pause', 'warning'],
  Merged: ['circle-check', 'success'],
};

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

/** Tells a Jira ticket from a GitHub issue wherever only its key is shown. */
@Component({
  selector: 'gw-source-mark',
  imports: [GwIcon],
  template: `<svg class="gw-icon" [lucideIcon]="source() === 'jira' ? 'layers' : 'circle-dot'"></svg
    ><span class="gw-sr-only">{{ source() === 'jira' ? 'Jira' : 'GitHub' }}</span>`,
  host: {
    class: 'studio-meta',
    '[class.gw-fg-info]': "source() === 'jira'",
    '[class.gw-fg-primary]': "source() === 'github'",
    '[title]': "source() === 'jira' ? 'Jira' : 'GitHub'",
  },
})
export class SourceMark {
  readonly source = input.required<string>();
}

@Component({
  selector: 'gw-run-state',
  imports: [GwIcon],
  template: `<svg class="gw-icon gw-icon--sm" [lucideIcon]="look()[0]"></svg>{{ status() }}`,
  host: { '[class]': "'studio-meta gw-text-small gw-fg-' + look()[1]" },
})
export class RunState {
  readonly status = input.required<string>();
  protected readonly look = computed(() => runStates[this.status()] ?? runStates['To do']);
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
