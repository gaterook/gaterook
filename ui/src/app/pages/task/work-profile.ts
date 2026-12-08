import { WorkProfile } from '../../core/api/development.api';

export const WORK_PROFILES: readonly {id: WorkProfile; label: string; hint: string}[] = [
  {id: 'quick', label: 'Quick fix', hint: 'A small, localized change with one focused check.'},
  {id: 'standard', label: 'Standard', hint: 'A short plan, affected checks and code review.'},
  {id: 'tdd', label: 'Feature with TDD', hint: 'A reviewed test plan and a failing and passing test for each behavior.'},
];

export function workProfileLabel(profile: WorkProfile): string {
  return WORK_PROFILES.find(p => p.id === profile)!.label;
}

export function reviewerLabel(role: string): string {
  return ({ 'code-review': 'Code review', security: 'Security review', tests: 'Test review' })[role] ?? role;
}
