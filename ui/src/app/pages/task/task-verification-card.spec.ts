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

it('shows an observed result without exposing execution controls or internal identifiers', async () => {
  const {api, el} = await render({...record, checks: [{...pending, outcome: 'passed', discovered: 1, passed: 1}, pending]});
  expect(el.textContent).toContain('The document links resolve.');
  expect(el.textContent).not.toContain('snapshot-1');
  expect(el.querySelector('button, select, input')).toBeNull();
  expect(api.prepareCheck).not.toHaveBeenCalled();
  expect(api.executeCheck).not.toHaveBeenCalled();
});

it('distinguishes the expected failure from a passing fix', async () => {
  const {el} = await render({...record, workProfile: 'tdd', checks: [{...pending, phase: 'red', outcome: 'expected-red'}]});
  expect(el.textContent).toContain('The test reproduced the expected failure before the fix.');
});

it('explains an unavailable prerequisite', async () => {
  const {el} = await render({...record, checks: [{...pending, outcome: 'environment-blocked', diagnostic: 'Start Docker.'}]});
  expect(el.textContent).toContain('Start Docker.');
  expect(el.querySelector('button')).toBeNull();
});

it('does not request evidence for an unprofiled run', async () => {
  const {api} = await render(record, true);
  expect(api.verificationRecord).not.toHaveBeenCalled();
});
