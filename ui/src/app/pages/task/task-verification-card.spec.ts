import { TestBed } from '@angular/core/testing';
import { DevelopmentApi, ObservedCheck, VerificationRecord } from '../../core/api/development.api';
import { GwTaskVerification } from './task-verification-card';
import { pipeline, preview, run } from './task.fixtures';

const pending: ObservedCheck = {
  id: 'check-1', repository: 'application', criterion: 'Links open', tree: 'snapshot-1', recipe: 'markdown-links',
  selector: 'README.md', phase: 'check', environment: 'local-git', outcome: 'awaiting-approval',
  diagnostic: 'Check README.md in the approved tree', discovered: 0, passed: 0, failed: 0, skipped: 0,
};
const record: VerificationRecord = {
  tree: 'snapshot-1', workProfile: 'quick', mode: 'edit', round: 1,
  repositories: [{id: 'application'}], criteria: ['Links open'], checks: [],
};

async function render(view: VerificationRecord, legacy = false) {
  const api = {verificationRecord: vi.fn().mockResolvedValue(view), prepareCheck: vi.fn().mockResolvedValue(pending),
    executeCheck: vi.fn().mockResolvedValue({...pending, outcome: 'passed'}), revokeCheck: vi.fn()};
  TestBed.configureTestingModule({providers: [{provide: DevelopmentApi, useValue: api}]});
  const fixture = TestBed.createComponent(GwTaskVerification);
  const policy = {...preview().workPolicy!, workProfile: view.workProfile === 'legacy' || !view.workProfile ? 'quick' as const : view.workProfile};
  fixture.componentRef.setInput('run', run({state: legacy ? 'stopped' : 'idle',
    pipeline: pipeline('checks', [], {workPolicy: legacy ? null : policy, waiting: 'verification'})}));
  await fixture.whenStable();
  const el = fixture.nativeElement as HTMLElement;
  const button = (label: string) => Array.from(el.querySelectorAll('button')).find(b => b.textContent.trim() === label);
  return {fixture, api, el, button};
}

it('requires a separate approval for the displayed recipe on the current snapshot', async () => {
  const {api, fixture, el, button} = await render(record);
  const selector = el.querySelector<HTMLInputElement>('form input')!;
  selector.value = 'README.md';
  selector.dispatchEvent(new Event('input'));
  await fixture.whenStable();
  api.verificationRecord.mockResolvedValue({...record, checks: [pending]});
  button('Prepare check for approval')!.click();
  await fixture.whenStable();
  expect(api.prepareCheck).toHaveBeenCalledExactlyOnceWith('run_1', {repository: 'application', criterion: 'Links open',
    selector: 'README.md', recipe: 'markdown-links', phase: 'check', tree: 'snapshot-1'});
  expect(api.executeCheck).not.toHaveBeenCalled();
  expect(el.textContent).toContain(pending.diagnostic);
  button('Approve and execute')!.click();
  await fixture.whenStable();
  expect(api.executeCheck).toHaveBeenCalledExactlyOnceWith('run_1', 'check-1', 'snapshot-1');
});

it('allows the operator to cancel a running background check', async () => {
  const {api, button, fixture} = await render({...record, checks: [{...pending, outcome: 'running'}]});
  api.verificationRecord.mockResolvedValue({...record, checks: [{...pending, outcome: 'revoked'}]});
  button('Cancel running check')!.click();
  await fixture.whenStable();
  expect(api.revokeCheck).toHaveBeenCalledExactlyOnceWith('run_1', pending.id);
  expect(button('Cancel running check')).toBeUndefined();
});

it('keeps stale approvals and plan-only execution disabled', async () => {
  const {api, button} = await render({...record, tree: 'snapshot-2', mode: 'plan', checks: [pending]});
  expect(button('Approve and execute')!.disabled).toBe(true);
  expect(button('Prepare check for approval')).toBeUndefined();
  expect(api.executeCheck).not.toHaveBeenCalled();
});

it('prepares the required workspace build under the server-selected criterion', async () => {
  const obligation = {repository: 'ui-repo', criterion: 'ui-change', recipe: 'npm-build' as const,
    selector: 'ui', reason: 'Build the changed workspace.'};
  const {api, el, button, fixture} = await render({...record, workProfile: 'standard',
    repositories: [...record.repositories, {id: 'ui-repo'}], criteria: [...record.criteria, 'ui-change'],
    criterionLabels: {'ui-change': 'The changed component compiles'}, obligations: [obligation]});
  expect(el.textContent).toContain('The changed component compiles');
  button('Use this check')!.click();
  await fixture.whenStable();
  button('Prepare check for approval')!.click();
  await fixture.whenStable();
  expect(api.prepareCheck).toHaveBeenCalledExactlyOnceWith('run_1', {tree: 'snapshot-1', phase: 'check',
    repository: 'ui-repo', criterion: 'ui-change', recipe: 'npm-build', selector: 'ui'});
  expect(api.executeCheck).not.toHaveBeenCalled();
});

it('uses the same selected RED test and assertion for GREEN against the current snapshot', async () => {
  const red: ObservedCheck = {...pending, phase: 'red', recipe: 'node-test', outcome: 'expected-red',
    selector: 'test/recall.test.mjs', testFile: 'test/recall.test.mjs', expectedFailure: 'stored value is recalled',
    reconstructed: true, assertionCase: 'recall returns the stored value'};
  const {api, el, button, fixture} = await render({...record, tree: 'fixed-snapshot', workProfile: 'tdd', checks: [red]});
  expect(el.textContent).toContain('RED reconstructed on the saved baseline.');
  button('Prepare GREEN for this test')!.click();
  await fixture.whenStable();
  button('Prepare check for approval')!.click();
  await fixture.whenStable();
  expect(api.prepareCheck).toHaveBeenCalledExactlyOnceWith('run_1', {tree: 'fixed-snapshot', phase: 'green',
    repository: red.repository, criterion: red.criterion, recipe: red.recipe, selector: red.selector,
    testFile: red.testFile, expectedFailure: red.expectedFailure});
  expect(api.executeCheck).not.toHaveBeenCalled();
});

it('prepares a planned TDD baseline with its test and exact failure marker', async () => {
  const planned = {id: 'case-1', method: 'tdd' as const, repository: 'application', recipe: 'node-test' as const,
    selector: 'test/value.test.mjs', testFile: 'test/value.test.mjs', expected: 'Returns a stored record',
    expectedFailure: 'stored value missing', procedure: 'Store a record and read it back.'};
  const {api, el, button, fixture} = await render({...record, workProfile: 'tdd',
    criteria: [planned.id], plannedChecks: [planned]});
  expect(el.textContent).toContain(planned.expected);
  expect(el.textContent).toContain(planned.procedure);
  button('Use this case')!.click();
  await fixture.whenStable();
  button('Prepare check for approval')!.click();
  await fixture.whenStable();
  expect(api.prepareCheck).toHaveBeenCalledExactlyOnceWith('run_1', {tree: record.tree, phase: 'baseline',
    criterion: planned.id, repository: planned.repository, recipe: planned.recipe, selector: planned.selector,
    testFile: planned.testFile, expectedFailure: planned.expectedFailure});
});

it('reads the stopped legacy worktree only after an explicit request', async () => {
  const {api, button, fixture} = await render({...record, workProfile: null}, true);
  expect(api.verificationRecord).not.toHaveBeenCalled();
  button('Verify stopped worktree')!.click();
  await fixture.whenStable();
  expect(api.verificationRecord).toHaveBeenCalledExactlyOnceWith('run_1');
  expect(api.prepareCheck).not.toHaveBeenCalled();
});
