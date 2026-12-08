import { ChangeDetectionStrategy, Component, computed, effect, inject, input, linkedSignal, output, resource, signal } from '@angular/core';
import {
  CheckObligation, CheckRecipe, CheckRequest, DevelopmentApi, ObservedCheck, PlannedCheck, Run, VerificationPhase, WorkProfile,
} from '../../core/api/development.api';
import { problem } from '../tasks/trackers.data';
import { workProfileLabel } from './work-profile';

const RECIPES: readonly {id: CheckRecipe; label: string; selector: string}[] = [
  {id: 'node-test', label: 'Node test', selector: 'Test file path'},
  {id: 'npm-test', label: 'npm test', selector: 'Workspace name (optional)'},
  {id: 'npm-build', label: 'npm build', selector: 'Workspace name (optional)'},
  {id: 'maven-test', label: 'Maven unit tests', selector: 'Test class or Class#method'},
  {id: 'maven-verify', label: 'Maven integration tests', selector: 'Test class or Class#method'},
  {id: 'markdown-links', label: 'Check Markdown links', selector: 'Markdown file path'},
  {id: 'manual-content', label: 'Inspect file contents', selector: 'Reviewed file path'},
];

const OUTCOMES: Readonly<Record<string, string>> = {
  'awaiting-approval': 'Ready for your approval', passed: 'Passed', 'manual-passed': 'Confirmed by you',
  'product-failure': 'Product failure', 'environment-blocked': 'Environment blocked', inconclusive: 'Inconclusive',
  'read-only': 'Reviewed by reading', 'intentionally-skipped': 'Intentionally skipped',
  'deferred-after-merge': 'Deferred until after merge', 'expected-red': 'Expected RED',
  'build-passed': 'Build passed', 'baseline-captured': 'Baseline captured', superseded: 'Superseded', interrupted: 'Interrupted',
  running: 'Running', revoked: 'Approval revoked',
};

@Component({
  selector: 'section[gwTaskVerification]',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {class: 'gw-card', 'aria-labelledby': 'tk-evidence-title'},
  templateUrl: './task-verification-card.html',
})
export class GwTaskVerification {
  private readonly api = inject(DevelopmentApi);
  readonly run = input.required<Run>();
  readonly changed = output<Run>();
  readonly refresh = output<void>();

  protected readonly profileLabel = workProfileLabel;
  protected readonly outcomeLabel = (outcome: string) => OUTCOMES[outcome] ?? outcome.replaceAll('-', ' ');
  protected readonly errorMessage = (error: unknown) => problem(error, 'Verification unavailable').detail;
  private readonly runId = computed(() => this.run().id);
  protected readonly inspectLegacy = linkedSignal({source: this.runId, computation: () => false});
  protected readonly state = resource({
    params: () => (this.run().pipeline?.workPolicy || this.inspectLegacy()) ? JSON.stringify([
      this.runId(), this.run().pipeline?.stage, this.run().pipeline?.round, this.run().pipeline?.waiting, this.run().state]) : undefined,
    loader: ({params}) => this.api.verificationRecord((JSON.parse(params) as string[])[0]),
  });
  protected readonly record = computed(() => this.state.hasValue() ? this.state.value() : null);
  constructor() {
    effect(onCleanup => {
      if (!this.record()?.checks.some(check => check.outcome === 'running')) return;
      const timer = setTimeout(() => this.state.reload(), 5000);
      onCleanup(() => clearTimeout(timer));
    });
  }

  protected criterionLabel(id: string): string {
    return this.record()?.criterionLabels?.[id] ?? (id === 'task' ? this.run().title : null) ?? id;
  }

  protected readonly canExecute = computed(() => {
    const view = this.record();
    return !!view && view.mode !== 'plan' && !['handed-off', 'discarded', 'changed'].includes(this.run().state);
  });

  protected currentApproval(c: ObservedCheck): boolean {
    const view = this.record();
    return !!view && this.canExecute() && c.tree === view.tree && (!c.round || c.round === view.round)
      && (!c.mode || c.mode === view.mode) && (!c.runState || c.runState === this.run().state);
  }
  protected readonly busy = signal('');
  protected readonly fault = signal('');
  protected readonly repository = linkedSignal(() => this.record()?.repositories[0]?.id ?? '');
  protected readonly criterion = linkedSignal(() => this.record()?.criteria[0] ?? '');
  protected readonly phase = linkedSignal<VerificationPhase>(() => this.run().pipeline?.workPolicy?.workProfile === 'tdd' ? 'baseline' : 'check');
  protected readonly recipe = linkedSignal<CheckRecipe>(() => this.phase() === 'check' ? 'markdown-links' : 'node-test');
  protected readonly recipes = computed(() => RECIPES.filter(recipe =>
    (recipe.id !== 'manual-content' || ['quick','standard'].includes(this.record()?.workProfile ?? ''))
    && (this.phase() === 'check' || ['node-test', 'maven-test', 'maven-verify'].includes(recipe.id))));
  protected readonly selectorLabel = computed(() => RECIPES.find(x => x.id === this.recipe())!.selector);
  protected readonly selector = linkedSignal({source: this.runId, computation: () => ''});
  protected readonly testFile = linkedSignal({source: this.runId, computation: () => ''});
  protected readonly expected = linkedSignal({source: this.runId, computation: () => ''});
  protected readonly changes = linkedSignal({source: this.runId, computation: () => ''});
  protected readonly isTdd = computed(() => this.phase() !== 'check');
  protected readonly canPrepare = computed(() => this.canExecute() && !!this.record()?.tree && !!this.repository() && !!this.criterion().trim()
    && (!this.isTdd() || (!!this.expected().trim() && !!this.testFile().trim() && !!this.selector().trim()))
    && (!['node-test','markdown-links','manual-content'].includes(this.recipe()) || !!this.selector().trim()));
  protected readonly showChangeRequest = computed(() => {
    const r = this.run();
    return !!r.pipeline?.workPolicy && ['checks', 'findings', 'hand-off'].includes(r.pipeline.stage)
      && ['working', 'idle', 'ready'].includes(r.state);
  });

  private async act(name: string, action: () => Promise<void>): Promise<void> {
    if (this.busy()) return;
    this.busy.set(name);
    this.fault.set('');
    const id = this.run().id;
    try {
      await action();
      if (this.run().id === id) this.refresh.emit();
    } catch (e) {
      if (this.run().id === id) this.fault.set(problem(e, 'Verification could not continue').detail);
    } finally {
      if (this.run().id === id) this.state.reload();
      this.busy.set('');
    }
  }

  protected prepare(): void {
    const r = this.record();
    if (!r || !this.canPrepare()) return;
    const request: CheckRequest = {
      tree: r.tree, repository: this.repository(), criterion: this.criterion().trim(), phase: this.phase(),
      recipe: this.recipe(), selector: this.selector().trim(),
      ...(this.isTdd() ? {testFile: this.testFile().trim(), expectedFailure: this.expected().trim()} : {}),
    };
    void this.act('prepare', async () => { await this.api.prepareCheck(this.run().id, request); });
  }

  protected approve(c: ObservedCheck): void {
    const r = this.record();
    if (!r || !this.currentApproval(c) || c.outcome !== 'awaiting-approval') return;
    void this.act(c.id, async () => { await this.api.executeCheck(this.run().id, c.id, c.tree); });
  }

  protected revoke(c: ObservedCheck): void {
    void this.act(c.id, async () => { await this.api.revokeCheck(this.run().id, c.id); });
  }

  protected applyObligation(o: CheckObligation): void {
    this.phase.set('check');
    this.recipe.set(o.recipe);
    this.repository.set(o.repository);
    this.criterion.set(o.criterion);
    this.selector.set(o.selector);
    this.testFile.set('');
    this.expected.set('');
  }

  protected selectCase(id: string): void {
    this.criterion.set(id);
    const planned = this.record()?.plannedChecks?.find(item => item.id === id);
    if (planned) this.applyCase(planned);
  }

  protected applyCase(planned: PlannedCheck): void {
    this.criterion.set(planned.id);
    this.phase.set(planned.method === 'tdd' ? 'baseline' : 'check');
    if (planned.repository) this.repository.set(planned.repository);
    this.recipe.set(planned.recipe ?? (planned.method === 'tdd' ? 'node-test' : 'markdown-links'));
    this.selector.set(planned.selector ?? '');
    this.testFile.set(planned.testFile ?? '');
    this.expected.set(planned.expectedFailure ?? '');
  }

  protected reuse(c: ObservedCheck, phase = c.phase): void {
    this.phase.set(phase);
    this.recipe.set(c.recipe);
    this.repository.set(c.repository);
    this.criterion.set(c.criterion);
    this.selector.set(c.selector);
    this.testFile.set(c.testFile ?? '');
    this.expected.set(c.expectedFailure ?? '');
  }

  protected escalate(profile: WorkProfile): void {
    const run = this.run(), p = run.pipeline;
    if (p?.waiting !== 'profile') return;
    void this.act('profile', async () => this.changed.emit(await this.api.changeWorkProfile(run.id, profile, p.round)));
  }

  protected requestChanges(): void {
    const run = this.run(), p = run.pipeline, text = this.changes().trim();
    if (!p || !text || !this.showChangeRequest()) return;
    void this.act('changes', async () => {
      this.changed.emit(await this.api.requestWorkChanges(run.id, text, p.stage, p.round));
      this.changes.set('');
    });
  }
}
