import { Component, computed, input } from '@angular/core';
import { GwIcon } from '../../kit/icons';
import { DiffStats } from '../run-review';
import { atWork, looks, stages, type Group, type Reason, type Stage, type Worked } from './stages';

/** The stage of a task as an icon with a name of its own. A spinner shows its agent at work. */
@Component({
  selector: 'gw-stage-mark',
  imports: [GwIcon],
  template: `@if (working()) {
      <span class="gw-spinner gw-spinner--sm" aria-hidden="true"></span>
    } @else {
      <svg class="gw-icon" [lucideIcon]="run()?.status === 'Stopped' && group() !== 'Done' ? 'circle-pause' : looks[group()][0]"></svg>
    }<span class="gw-sr-only">{{ group() }}</span>`,
  host: {
    '[class]': "'studio-meta gw-nav__icon gw-fg-' + looks[group()][1]",
    '[title]': 'group()',
  },
})
export class StageMark {
  readonly group = input.required<Group>();
  readonly run = input<Worked>();
  protected readonly looks = looks;
  protected readonly working = computed(() => atWork(this.run()));
}

/** Why a task stands in its group. */
@Component({
  selector: 'gw-stage-reason',
  imports: [DiffStats],
  template: `@if (reason(); as why) {
    @if (why.change; as change) {
      <gw-diff-stats [files]="[change]" />
    } @else if (why.text; as text) {
      <span class="gw-truncate" [class.gw-fg-warning]="why.tone === 'warning'">{{ text }}</span>
    }
  }`,
  styles: `
    :host {
      display: contents;
    }
  `,
})
export class StageReason {
  readonly reason = input.required<Reason | undefined>();
}

/** Where a task is on its way, in the row of its key. */
@Component({
  selector: 'ol[gwStageStepper]',
  imports: [GwIcon],
  template: `@for (name of stages; track name) {
    @let done = ($index < at() || at() === stages.length - 1) && !(unmerged() && name === 'Merged');
    <li
      class="gw-stepper__step"
      [title]="name"
      [attr.data-state]="done ? 'complete' : $index === at() ? 'current' : 'upcoming'"
      [attr.aria-current]="$index === at() ? 'step' : null"
    >
      <span class="gw-stepper__marker" aria-hidden="true"
        >@if (done) {
          <svg class="gw-icon gw-icon--sm" lucideIcon="check"></svg>
        } @else {
          {{ $index + 1 }}
        }</span
      >
      <span class="gw-stepper__label"
        >{{ name }}
        @if ($index < at()) {
          <span class="gw-sr-only">{{ done ? ', completed' : ', left out' }}</span>
        }
      </span>
    </li>
  }`,
  host: { class: 'gw-stepper gw-stepper--inline', '[attr.aria-label]': "'Stage of ' + name()" },
})
export class StageStepper {
  readonly stage = input.required<Stage>();
  /** The key of the task. */
  readonly name = input.required<string>();
  /** The task is done, and no branch has its work. */
  readonly unmerged = input(false);
  protected readonly stages = stages;
  protected readonly at = computed(() => stages.indexOf(this.stage()));
}

