import {
  BriefReport,
  DevelopmentAgent,
  HandOffPlan,
  Issue,
  PlanReport,
  PlanReviewReport,
  Run,
  RunItem,
  RunPipeline,
  RunPreview,
  RunStage,
  RunStageId,
  TestPlanReport,
  TrackerConnection,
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
    // As the core's PipelineRules.changeable: only what lies ahead, never Implementation.
    changeable: id !== 'implementation' && STAGE_ORDER.indexOf(id) > STAGE_ORDER.indexOf(stage),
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
