import { Component, afterNextRender, computed, input, output } from '@angular/core';
import { GwCodeBlock } from '../code/code-block';
import { GwIcon } from '../kit/icons';
import type { ApprovalRequest } from './model';
import { plural, requestPath } from './run-view';
import { TimeLeft } from './time-left';

const languages: Readonly<Record<string, string>> = {
  sql: 'SQL',
  json: 'JSON',
  shell: 'Shell',
  diff: 'Diff',
  text: 'Text',
};

/**
 * An action that GRAI holds for the person. It shows what would run and leads to the page of GRAI
 * that can decide it. Nothing here approves or declines it.
 */
@Component({
  selector: 'gw-approval-request',
  imports: [GwCodeBlock, GwIcon, TimeLeft],
  templateUrl: './approval-request.html',
  host: {
    class: 'gw-card gw-approval-request',
    role: 'region',
    'aria-labelledby': 'agent-request',
  },
})
export class ApprovalRequestCard {
  readonly request = input.required<ApprovalRequest>();
  /** The name of the agent that asks. */
  readonly agent = input.required<string>();
  /** The card is on the page. */
  readonly ready = output<void>();

  protected readonly href = computed(() => '#' + requestPath(this.request()));
  protected readonly language = computed(() => {
    const { language = '' } = this.request();
    return languages[language] ?? language;
  });
  protected readonly notes = computed(() => {
    const { altered, partial, unusual, text, more = 0 } = this.request();
    return [
      altered && 'This request changed after the agent made it. You can only decline it.',
      !altered && !text && 'GRAI shows the exact action.',
      !altered && text && partial && 'GRAI shows more of this action.',
      unusual && 'The text has hidden or misleading characters. GRAI marks them.',
      more && `${plural(more, 'more request')} ${more > 1 ? 'wait' : 'waits'} for you.`,
    ].filter((note) => !!note) as string[];
  });

  constructor() {
    afterNextRender(() => this.ready.emit());
  }
}
