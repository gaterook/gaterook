import { Run, RunStage, RunStagePart } from '../../core/api/development.api';
import { CHECKS, FOUND_BY, count, findingsOf } from './stage-report';
import { Entry } from './task.data';

export interface VerificationTarget {
  readonly runId: string;
  readonly stage: 'checks' | 'findings';
  readonly round: number;
}

export interface VerificationProgress {
  readonly target: VerificationTarget;
  readonly title: string;
  readonly detail: string;
  readonly running: boolean;
  readonly findings: readonly string[];
}

const checkNames = new Intl.ListFormat('en');

function reportedFindings(part: RunStagePart): readonly string[] {
  const report = part.report;
  return part.outcome === 'done' && report && 'verdict' in report && report.verdict === 'findings'
    ? (report.findings ?? []).map(f => f.finding) : [];
}

/** The displayed round only. Checks have their own sessions and continue between the main agent's turns. */
export function verificationProgress(run: Run | null): VerificationProgress | null {
  const p = run?.pipeline;
  if (!run || !p || (run.state !== 'idle' && run.state !== 'working')) return null;
  const { stage, round, waiting } = p;
  if (stage !== 'checks' && stage !== 'findings') return null;
  const target = { runId: run.id, stage, round } as const;
  if (stage === 'findings') {
    if (waiting !== 'rounds') return null;
    const report = findingsOf(p.stages.find(s => s.id === 'findings'));
    const findings = report?.round === round ? report.findings.map(f => f.from ? `${FOUND_BY[f.from]} · ${f.finding}` : f.finding) : [];
    return { target, title: 'Findings need your decision', detail: `Round ${round}`, running: false, findings };
  }
  if (waiting === 'profile') return null;
  if (waiting === 'verification') {
    return {target, title: 'The agent is verifying the changes',
      detail: 'GateRook will start the required reviews when the checks pass.', running: true, findings: []};
  }
  if (waiting && waiting !== 'limit' && waiting !== 'check') return null;
  const parts = p.stages.find(s => s.id === 'checks')?.parts ?? [];
  const checks = CHECKS.flatMap(c => {
    const part = parts.find(x => x.round === round && x.part === c.part);
    return part ? [{ part, name: FOUND_BY[c.part] }] : [];
  });
  const running = checks.filter(c => c.part.outcome === 'working').map(c => c.name.toLowerCase());
  const queued = checks.filter(c => c.part.outcome === 'queued').map(c => c.name.toLowerCase());
  const limited = checks.filter(c => c.part.outcome === 'limited').map(c => c.name.toLowerCase());
  const details = [`Round ${round}`];
  if (checks.length) details.push(`${checks.filter(c => c.part.outcome === 'done').length} of ${p.workPolicy?.reviewers.length ?? CHECKS.length} checks complete`);
  if (running.length) details.push(`Running ${checkNames.format(running)}`);
  if (queued.length) details.push(`Waiting to start ${checkNames.format(queued)}`);
  if (limited.length) details.push(`Usage limit reached for ${checkNames.format(limited)}`);
  const testPlan = p.stages.find(s => s.id === 'test-plan');
  const preparing = !checks.length && testPlan?.state === 'current';
  const title = waiting === 'limit' && !running.length ? 'Verification paused at the usage limit'
    : waiting === 'check' ? 'A check ended without a verdict'
    : preparing ? 'Waiting for the test plan'
    : !checks.length ? 'Preparing independent checks'
    : !running.length && queued.length ? 'Independent checks queued' : 'Checking the work';
  return {
    target, title, detail: details.join(' · '),
    running: !!running.length || (!waiting && !checks.length && !(preparing && testPlan?.outcome === 'queued')),
    findings: checks.flatMap(c => reportedFindings(c.part).map(f => `${c.name} · ${f}`)),
  };
}

interface CheckPreview {
  readonly round: number;
  readonly findings: readonly string[];
}

/** Match a check result to its own event. An older count-only event gets a preview only for an unambiguous report. */
export function checkPreviews(entries: readonly Entry[], checks: RunStage | undefined, historyLoaded: boolean): ReadonlyMap<string, CheckPreview> {
  const previews = new Map<string, CheckPreview>();
  const events = entries.filter((e): e is Extract<Entry, { kind: 'stage' }> => e.kind === 'stage' && e.checkPart !== undefined);
  const reports = (checks?.parts ?? []).flatMap(part => {
    const source = CHECKS.find(c => c.part === part.part);
    const findings = reportedFindings(part);
    return source && findings.length ? [{ part, findings, title: `${FOUND_BY[source.part]} found ${count(findings.length, 'finding')}` }] : [];
  });
  for (const e of events) {
    const legacy = e.checkPart === null && e.checkRound === null;
    const matches = legacy
      ? reports.filter(r => r.title === e.text)
      : reports.filter(r => r.part.round === e.checkRound && r.part.part === e.checkPart);
    if (matches.length !== 1) continue;
    const { part, findings } = matches[0];
    if (legacy && (!historyLoaded || events.filter(other => other.text === e.text).length !== 1 ||
        !(Date.parse(part.endedAt ?? '') <= Date.parse(e.at)))) continue;
    previews.set(e.id, { round: part.round, findings });
  }
  return previews;
}
