import {
  DevelopmentAgent,
  HandOffPlan,
  Issue,
  Run,
  RunItem,
  RunPipeline,
  RunPreview,
  RunStage,
  RunStageId,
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
