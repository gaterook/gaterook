import {
  BriefReport,
  ClosePull,
  CloseReports,
  DevelopmentAgent,
  HandOffDone,
  HandOffPlan,
  HandOffLocalReport,
  HandOffReport,
  Issue,
  PlanReport,
  PlanReviewReport,
  Run,
  RunItem,
  RunPipeline,
  RunPreview,
  RunStage,
  RunStageId,
  RunStagePart,
  TestPlanReport,
  TrackerConnection,
  WorkReport,
} from '../../core/api/development.api';

/*
 * Test data only (imported by the specs, never by the page): PAY-311 of the demo world, Claude Code on the Personal
 * account, in the shapes the admin API answers.
 */

const STAGE_ORDER: readonly RunStageId[] = [
  'brief', 'plan', 'plan-review', 'test-plan', 'implementation', 'checks', 'findings', 'hand-off', 'close',
];
/** Where a stage stands in the run: the test plan is written alongside Implementation. */
const stageAt = (id: RunStageId) => STAGE_ORDER.indexOf(id === 'test-plan' ? 'implementation' : id);

/** A run's stages as the core gives them (`Run.pipeline`), on `stage` with `off` turned off. */
export function pipeline(stage: RunStageId, off: readonly RunStageId[] = [], more: Partial<RunPipeline> = {}): RunPipeline {
  const stages = STAGE_ORDER.map((id): RunStage => ({
    id,
    state: off.includes(id)
      ? 'skipped'
      : stageAt(id) < stageAt(stage) ? 'done' : stageAt(id) === stageAt(stage) ? 'current' : 'pending',
    // As the core's PipelineRules.changeable: only what lies ahead, never Implementation or Hand off.
    changeable: id !== 'implementation' && id !== 'hand-off' && STAGE_ORDER.indexOf(id) > STAGE_ORDER.indexOf(stage),
  }));
  return {
    stage,
    risk: null,
    waiting: null,
    round: 1,
    done: stages.filter((s) => s.state === 'done').length,
    total: STAGE_ORDER.length - off.length,
    skipped: off.length,
    stages,
    ...more,
  };
}

/** `p` with stage `id` changed: its result as the core gives it (summary, rounds, outcome, end, report). */
export function withStage(p: RunPipeline, id: RunStageId, more: Partial<RunStage>): RunPipeline {
  return { ...p, stages: p.stages.map((s) => (s.id === id ? { ...s, ...more } : s)) };
}

/** PAY-311's brief, plan and review, in the agent's words (`report_brief`, `report_plan`, `report_plan_review`). */
export const BRIEF_REPORT: BriefReport = {
  goal: 'A refund webhook that fails is sent again, so customers learn about their refund.',
  criteria: ['A failed refund webhook is retried with backoff', 'After the last try, the failure is logged with the refund id'],
  outOfScope: ['The payment provider’s own retries'],
  risk: 'medium',
  riskReason: 'it changes how refunds reach customers',
  questions: ['How many tries before it gives up?'],
};
export const PLAN_REPORT: PlanReport = {
  steps: ['Add a failing test for a retry that succeeds', 'Retry failed webhooks with backoff', 'Log the last failure'],
  now: 'RefundWebhookJob posts once; a failure is logged and dropped.',
  alternatives: 'A retry queue with a dead-letter table: more than this needs.',
  threats: 'A retry after a slow success sends the webhook twice.',
  rollback: 'Revert the commit.',
};
export const REVIEW_REPORT: PlanReviewReport = { verdict: 'no-blockers', notes: ['Cap the total wait.'] };
/** PAY-311's test plan (`report_test_plan`): three cases from the brief's two criteria. */
export const TEST_PLAN_REPORT: TestPlanReport = {
  cases: [
    { case: 'A webhook that fails once is sent again and succeeds', criteria: [1], where: 'local', kind: 'main' },
    { case: 'After the last try the refund id is in the log', criteria: [2], where: 'local', kind: 'edge' },
    { case: 'A refund on stage reaches the customer after a failure', criteria: [1, 2], where: 'test-environment', kind: 'main' },
  ],
};

/** PAY-311's work as the agent reported it (`report_work`). */
export const WORK_REPORT: WorkReport = {
  summary: 'A failed refund webhook is sent again 3 times with backoff; after the last try the refund id is logged.',
  checks: [{ command: 'npm test -- refunds', result: 'passed', detail: '14 passed' }],
  rollback: 'Revert the commit.',
  documents: ['docs/refunds.md'],
  open: ['The backoff stops at 30 s.'],
};

/** A check of round 1 as the core gives it: done and passed unless `more` says otherwise. */
export const check = (part: 'tests' | 'code-review' | 'security', more: Partial<RunStagePart> = {}): RunStagePart => ({
  round: 1,
  part,
  outcome: 'done',
  summary: 'Passed',
  startedAt: '2026-10-22T12:30:00Z',
  endedAt: '2026-10-22T12:34:00Z',
  report: { verdict: 'passed', evidence: [part === 'tests' ? '3 of 3 cases passed' : 'Nothing to change'] },
  ...more,
});

/** The three checks of a round, each passed unless `more` changes it. */
export const checks = (round = 1, more: Partial<Record<'tests' | 'code-review' | 'security', Partial<RunStagePart>>> = {}) =>
  (['tests', 'code-review', 'security'] as const).map((part) => check(part, { round, ...more[part] }));

/**
 * PAY-311 past its work, on `stage` (Checks or later): the brief, the plan, its review, the test plan and the work
 * reported (each that isn't off), with `more` for the pipeline.
 */
export function afterWork(stage: RunStageId, off: readonly RunStageId[] = [], more: Partial<RunPipeline> = {}): RunPipeline {
  let p = pipeline(stage, off, { risk: 'medium', limit: 3, workMode: 'edit', ...more });
  const done = (id: RunStageId, result: Partial<RunStage>) => {
    if (!off.includes(id)) p = withStage(p, id, { rounds: 1, outcome: 'done', ...result });
  };
  done('brief', { summary: '2 criteria · medium risk', endedAt: '2026-10-22T12:07:00Z', report: BRIEF_REPORT });
  done('plan', { summary: '3 steps', endedAt: '2026-10-22T12:10:00Z', report: PLAN_REPORT });
  done('plan-review', {
    summary: 'No blockers, 1 note', endedAt: '2026-10-22T12:11:00Z', approvedAt: '2026-10-22T12:12:00Z', report: REVIEW_REPORT,
  });
  // Written: done, also while the work goes on (as the core's stage state has it).
  done('test-plan', { state: 'done', summary: '3 cases', endedAt: '2026-10-22T12:20:00Z', report: TEST_PLAN_REPORT });
  const work = { startedAt: '2026-10-22T12:12:00Z', endedAt: '2026-10-22T12:29:00Z', report: WORK_REPORT };
  p = withStage(p, 'implementation', {
    rounds: 1, outcome: 'done', summary: 'Reported', endedAt: work.endedAt, report: WORK_REPORT,
    parts: [{ round: 1, part: 'main', outcome: 'done', summary: 'Reported', ...work }],
  });
  return p;
}

/**
 * PAY-311 handed off at 12:40 in GateRook's own way: the branch pushed, pull request #214 opened, a comment on the issue
 * and the issue moved to In Review (`Run.handoff`).
 */
export const HANDED_OFF: HandOffDone = {
  commitSha: 'def4567',
  branch: 'gaterook/pay-311',
  pullRequestUrl: 'https://github.com/acme/payments-api/pull/214',
  compareUrl: null,
  via: 'gh',
  commented: true,
  moved: 'Move to In Review',
  warnings: [],
  at: '2026-10-22T12:40:00Z',
  loggedSeconds: null,
  repositories: [{
    id: 'repo_1', folderDisplay: '~/code/payments-api', branch: 'gaterook/pay-311', commitSha: 'def4567',
    pullRequestUrl: 'https://github.com/acme/payments-api/pull/214', compareUrl: null, via: 'gh', pushed: true,
  }],
};

/** The same hand-off with the pull request left out: the branch went out, and nothing is open or written. */
export const LEFT_OUT: HandOffDone = {
  ...HANDED_OFF, pullRequestUrl: null, via: null, commented: false, moved: null,
  repositories: [{ ...HANDED_OFF.repositories![0], pullRequestUrl: null, via: null }],
};

const COMPARE = 'https://github.com/acme/payments-api/compare/main...gaterook/pay-311';

/** The same hand-off where GateRook couldn't open the pull request: the person opens it from its compare page. */
export const COMPARE_ONLY: HandOffDone = {
  ...LEFT_OUT, compareUrl: COMPARE, repositories: [{ ...LEFT_OUT.repositories![0], compareUrl: COMPARE }],
};

/**
 * PAY-311's stages after `done`, its checks passed in round 1: on Close, which waits for the merge, or still on Hand off
 * when the pull request was left out. Hand off keeps GateRook's report of what it did, as the core writes it.
 */
export function handedOff(done: HandOffDone = HANDED_OFF, off: readonly RunStageId[] = []): RunPipeline {
  const leftOut = !done.pullRequestUrl && !done.compareUrl;
  let p = afterWork(leftOut ? 'hand-off' : 'close', off);
  if (!off.includes('checks'))
    p = withStage(p, 'checks', { parts: checks(1), summary: 'All 3 passed', outcome: 'done', endedAt: '2026-10-22T12:34:00Z' });
  const { branch, commitSha, pullRequestUrl, compareUrl, via, commented, moved } = done;
  const report: HandOffReport = { branch, commitSha, pullRequestUrl, compareUrl, via, commented, moved };
  // The core's summary knows the first pull request only.
  const summary = pullRequestUrl ? `By you · pull request #${/\/pull\/(\d+)$/.exec(pullRequestUrl)?.[1]}` : 'Pushed by you · no pull request yet';
  return withStage(p, 'hand-off', { rounds: 1, outcome: leftOut ? 'waiting' : 'done', endedAt: done.at, report, summary });
}

/**
 * PAY-311 merged into main on this computer from Hand off at 12:40, nothing pushed: by the person, or by the agent
 * with its merge tool (`by`). Close follows the merge, or with Close off (`off`) the run ends there.
 */
export function mergedLocally(by?: 'agent', off: readonly RunStageId[] = []): RunPipeline {
  const p = withStage(afterWork('close', off), 'checks', { parts: checks(1), summary: 'All 3 passed', outcome: 'done', endedAt: '2026-10-22T12:34:00Z' });
  const report: HandOffLocalReport = {
    via: 'local', branch: 'gaterook/pay-311', ...(by ? { by } : {}),
    merges: [{ id: 'repo_1', branch: 'gaterook/pay-311', target: 'main', folder: '~/code/payments-api', sha: 'abc1234' }],
  };
  // The core's summary has no agent's name.
  const summary = by ? 'Merged by the agent on this computer' : 'Merged by you on this computer';
  return withStage(p, 'hand-off', { rounds: 1, outcome: 'done', endedAt: '2026-10-22T12:40:00Z', report, summary });
}

/** Pull request #214 as Close reads it: open, CI passed on its head. */
export const PULL_214: ClosePull = {
  id: 'repo_1', branch: 'gaterook/pay-311', folder: '~/code/payments-api',
  url: 'https://github.com/acme/payments-api/pull/214', number: 214, state: 'open', base: 'main', ci: 'passed',
};

/** The same pull request merged into main at 13:10, CI passed on the merge. */
export const MERGED_214: ClosePull = {
  ...PULL_214, state: 'merged', mainCi: 'passed', mergeSha: 'fed9876', mergedAt: '2026-10-22T13:10:00Z',
};

/** A part of Close in round 1 (merge, environment, retro or main), done unless `more` says otherwise. */
export const closePartOf = (part: 'merge' | 'environment' | 'retro' | 'main', more: Partial<RunStagePart> = {}): RunStagePart => ({
  round: 1, part, outcome: 'done', summary: null, startedAt: null, endedAt: null, report: null, ...more,
});

/** Close's merge part: pull request #214 merged at 13:10 and read through `gh`. */
export const MERGED = closePartOf('merge', {
  summary: 'Pull request #214 merged', startedAt: '2026-10-22T12:40:00Z', endedAt: '2026-10-22T13:12:00Z',
  report: { pulls: [MERGED_214], via: 'cli' },
});

/**
 * PAY-311 on Close after the hand-off at 12:40 (pull request #214): Close's `parts` of round 1, what it waits for and
 * `close` for the stage itself. As the core's read has it, Close's line is the close's own once it is in, else its
 * latest part of the round: the retrospective, the test environment, the merge.
 */
export function closing(parts: readonly RunStagePart[], more: Partial<RunPipeline> = {}, close: Partial<RunStage> = {}): RunPipeline {
  const p = { ...handedOff(), ...more };
  const of = (part: string) => parts.find((x) => x.round === p.round && x.part === part);
  const shown = of('main') ?? of('retro') ?? of('environment') ?? of('merge');
  const line: Partial<RunStage> = shown
    ? { summary: shown.summary ?? null, outcome: shown.outcome, endedAt: shown.endedAt ?? null, report: (shown.report ?? null) as CloseReports | null }
    : {};
  return withStage(p, 'close', { ...line, parts, ...close });
}

/** PAY-311 on Plan review, whose session stopped at the account's usage limit, which resets at 16:00. */
export function limitedReview(): RunPipeline {
  const p = withStage(waitingApproval(), 'plan-review', {
    summary: null, report: null, rounds: 1, outcome: 'limited', endedAt: '2026-10-22T16:00:00Z',
  });
  return { ...p, waiting: 'limit' };
}

/** PAY-311 on Plan review, reviewed at 12:11 with no blockers and 1 note: medium risk, so it waits for approval. */
export function waitingApproval(review: Partial<RunStage> = {}): RunPipeline {
  let p = pipeline('plan-review', [], { risk: 'medium', waiting: 'approval', done: 2, workMode: 'edit' });
  p = withStage(p, 'brief', {
    summary: '2 criteria · medium risk', rounds: 1, outcome: 'done', endedAt: '2026-10-22T12:07:00Z', report: BRIEF_REPORT,
  });
  p = withStage(p, 'plan', {
    summary: '3 steps', rounds: 1, outcome: 'done', endedAt: '2026-10-22T12:10:00Z', report: PLAN_REPORT,
  });
  return withStage(p, 'plan-review', {
    summary: 'No blockers, 1 note', rounds: 1, outcome: 'done', endedAt: '2026-10-22T12:11:00Z', report: REVIEW_REPORT,
    ...review,
  });
}

export const JIRA: TrackerConnection = {
  id: 'tc_1',
  kind: 'jira',
  label: 'Jira',
  name: 'acme-atlassian-net',
  baseUrl: 'https://acme.atlassian.net',
  deployment: 'cloud',
  login: 'alex@acme.example',
  accountName: 'Alex Morgan',
  allowPrivate: false,
  settings: {},
  connectedAt: '2026-10-14T08:20:00Z',
  version: 4,
  auth: 'token',
  state: 'connected',
};

export const AGENTS = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    state: 'ready',
    methods: [],
    accounts: [
      {
        id: 'ac_cc_1',
        name: 'Work',
        isDefault: true,
        verified: true,
        signIn: 'signedIn',
        signedInAs: 'alex@acme.example',
        limitedUntil: null,
      },
      {
        id: 'ac_cc_2',
        name: 'Personal',
        isDefault: false,
        verified: true,
        signIn: 'signedIn',
        signedInAs: 'alex.morgan@mail.example',
        limitedUntil: null,
      },
    ],
  },
  {
    id: 'codex',
    name: 'Codex',
    state: 'ready',
    methods: [],
    accounts: [
      {
        id: 'ac_cx_1',
        name: 'Work',
        isDefault: true,
        verified: true,
        signIn: 'notSignedIn',
        signedInAs: null,
        limitedUntil: null,
      },
    ],
  },
] as unknown as DevelopmentAgent[];

export const ISSUE: Issue = {
  connectionId: 'tc_1',
  key: 'PAY-311',
  title: 'Retry failed refund webhooks',
  status: 'In Progress',
  statusCategory: 'indeterminate',
  priority: 'Medium',
  assignee: 'Alex Morgan',
  url: 'https://acme.atlassian.net/browse/PAY-311',
  updatedAt: '2026-10-22T12:00:00Z',
  projectKey: 'PAY',
  projectName: 'Payments',
  type: 'Bug',
  description: 'Refund webhooks that fail are lost.\n\nRetry them a few times.',
};

export const run = (more: Partial<Run> = {}): Run => ({
  id: 'run_1',
  connectionId: 'tc_1',
  trackerKind: 'jira',
  key: 'PAY-311',
  title: 'Retry failed refund webhooks',
  url: 'https://acme.atlassian.net/browse/PAY-311',
  scope: 'PAY',
  folder: '/Users/alex/code/payments-api',
  folderDisplay: '~/code/payments-api',
  agent: 'claude-code',
  accountId: 'ac_cc_2',
  state: 'working',
  waiting: null,
  mode: 'edit',
  model: 'opus',
  effort: null,
  branch: 'gaterook/pay-311',
  baseBranch: 'main',
  baseSha: 'abc123',
  worktree: '/Users/alex/code/payments-api/.worktrees/pay-311',
  worktreeDisplay: '~/code/payments-api/.worktrees/pay-311',
  endpoints: ['default'],
  approvals: 0,
  prUrl: null,
  handoff: null,
  error: null,
  seq: 9,
  createdAt: '2026-10-22T12:05:00Z',
  updatedAt: '2026-10-22T12:27:00Z',
  endedAt: null,
  version: 3,
  ...more,
});

export const item = (seq: number, kind: string, payload: Record<string, unknown>): RunItem => ({
  itemId: `it_${seq}`,
  seq,
  position: seq,
  kind,
  payload,
  done: true,
  at: `2026-10-22T12:${String(seq + 5).padStart(2, '0')}:00Z`,
});

/** PAY-311's conversation up to the question that waits. */
export const ITEMS: readonly RunItem[] = [
  item(1, 'user', { text: 'Work on PAY-311: Retry failed refund webhooks.' }),
  item(2, 'tool', { kind: 'read', paths: ['src/refunds/webhook.ts', 'src/refunds/retry.ts'] }),
  item(3, 'plan', {
    steps: [
      { text: 'Read the webhook handler', status: 'completed' },
      { text: 'Find where failures are dropped', status: 'completed' },
      { text: 'Choose the retry limit', status: 'in_progress' },
      { text: 'Add the retries and tests', status: 'pending' },
    ],
  }),
  item(4, 'tool', { kind: 'edit', paths: ['src/refunds/retry.ts'] }),
  item(5, 'tool', { kind: 'execute', command: 'npm test -- refunds', status: 'completed' }),
  item(6, 'text', { text: 'The handler drops a webhook after one failure.' }),
  item(7, 'question', {
    text: 'Retry 3 times or 5 times?',
    choices: ['3 times', '5 times'],
    state: 'waiting',
  }),
];

export const preview = (more: Partial<RunPreview> = {}): RunPreview => ({
  previewId: 'pv_1',
  workPolicy: {
    workProfile: 'standard', version: 1, revision: 0, reviewers: ['code-review'], requirements: ['Run the affected suite.'],
    stages: ['brief', 'plan', 'implementation', 'checks', 'findings', 'hand-off'],
    requiredStages: ['brief', 'plan', 'implementation', 'checks', 'findings', 'hand-off'],
  },
  connectionId: 'tc_1',
  trackerKind: 'jira',
  key: 'PAY-311',
  title: 'Retry failed refund webhooks',
  url: 'https://acme.atlassian.net/browse/PAY-311',
  scope: 'PAY',
  folder: '/Users/alex/code/payments-api',
  folderDisplay: '~/code/payments-api',
  folders: [{ id: 'pf_api', folder: '/Users/alex/code/payments-api', folderDisplay: '~/code/payments-api', baseBranch: 'main' }],
  folderId: 'pf_api',
  folderIds: ['pf_api'],
  remoteBranches: [],
  folderSource: 'scope',
  baseBranch: 'main',
  branch: 'gaterook/pay-311',
  agent: 'claude-code',
  agentName: 'Claude Code',
  accountId: 'ac_cc_1',
  accountName: 'Work',
  mode: 'edit',
  model: null,
  effort: null,
  message: 'Work on PAY-311: Retry failed refund webhooks.',
  skills: [
    { id: '/ecc:orch-fix-defect', provider: 'ECC', name: 'Fix a defect', description: 'Reproduce and fix a defect.' },
    { id: '/ecc:orch-add-feature', provider: 'ECC', name: 'Add a feature', description: 'Implement a new capability.' },
  ],
  masked: 0,
  endpoints: [
    { slug: 'default', description: 'Local tools', env: 'dev' },
    { slug: 'billing', description: null, env: 'stage' },
  ],
  problems: [],
  startStatus: null,
  warnings: [],
  images: [],
  expiresAt: '2026-10-22T13:00:00Z',
  ...more,
});

export const PLAN: HandOffPlan = {
  runId: 'run_1',
  headSha: 'def456',
  localMergeHeadSha: 'cab321',
  localMergeProblems: [],
  treeSha: 'fed654',
  branch: 'gaterook/pay-311',
  baseBranch: 'main',
  repository: 'acme/payments-api',
  pullRequestVia: 'cli',
  pullRequestUrl: null,
  commitMessage: 'PAY-311: Retry failed refund webhooks',
  summary: 'Refund webhooks are retried 3 times.',
  moves: [
    { id: 'leave', label: 'Leave it in its current status', preferred: false, status: null },
    { id: '31', label: 'Move to In Review', preferred: true, status: 'In Review' },
    { id: '41', label: 'Move to Done', preferred: false, status: 'Done' },
  ],
  files: [
    {
      path: 'src/refunds/retry.ts',
      from: null,
      status: 'modified',
      insertions: 12,
      deletions: 3,
      binary: false,
      protectedPlace: false,
    },
  ],
  insertions: 12,
  deletions: 3,
  uncommitted: true,
  commitsAhead: 0,
  secrets: 0,
  warnings: [],
  problems: [],
  comment: true,
  worklog: false,
  pullRequestBody: 'Refund webhooks are retried 3 times.',
};
