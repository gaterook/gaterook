import { TestBed } from '@angular/core/testing';
import { ApiClient } from './api-client';
import { DevelopmentApi, trackerHost } from './development.api';

describe('DevelopmentApi', () => {
  let http: {
    get: ReturnType<typeof vi.fn>;
    post: ReturnType<typeof vi.fn>;
    put: ReturnType<typeof vi.fn>;
    patch: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
  };
  let api: DevelopmentApi;

  beforeEach(() => {
    http = {
      get: vi.fn().mockResolvedValue([]),
      post: vi.fn().mockResolvedValue({}),
      put: vi.fn().mockResolvedValue({}),
      patch: vi.fn().mockResolvedValue({}),
      delete: vi.fn().mockResolvedValue(null),
    };
    TestBed.configureTestingModule({ providers: [{ provide: ApiClient, useValue: http }] });
    api = TestBed.inject(DevelopmentApi);
  });

  it('reads the kinds of ticket system, the connections and their projects', async () => {
    await api.trackers();
    await api.connections();
    await api.scopes('tc_1/x');
    expect(http.get.mock.calls).toEqual([
      ['/api/development/trackers'],
      ['/api/development/connections'],
      ['/api/development/connections/tc_1%2Fx/scopes'],
    ]);
  });

  it('sends a PR confirmation only to the registered repository and selected action', async () => {
    const path = '/api/development/runs/run%2F1/repositories/repo%2F2/pull-request';
    const review = { agentGeneration: 3, number: 42, url: 'https://github.com/acme/web/pull/42',
      base: 'release/2.4', headSha: 'b'.repeat(40) };
    await api.repositoryPull('run/1', 'repo/2');
    await api.draftPull('run/1', 'repo/2', review);
    await api.mergePull('run/1', 'repo/2', review);
    expect(http.get).toHaveBeenCalledExactlyOnceWith(path, { manualTree: undefined });
    expect(http.post.mock.calls).toEqual([[path + '/draft', review], [path + '/merge', review]]);
  });

  it('reads a switch summary locally and confirms the reviewed digest for the selected destination', async () => {
    const run = { id: 'run/1', agent: 'claude-code', accountId: 'a1', version: 4 };
    http.get.mockResolvedValue({ text: 'Recovered conversation context', digest: 'approved' });
    const context = await api.switchContext(run.id);
    expect(http.get).toHaveBeenCalledExactlyOnceWith('/api/development/runs/run%2F1/switch-context');
    await api.switchAgent(run, 'codex', 'b2', context.digest!, true);
    expect(http.post).toHaveBeenCalledExactlyOnceWith('/api/development/runs/run%2F1/switch-agent', {
      fromAgent: 'claude-code', fromAccountId: 'a1', version: 4, agent: 'codex', accountId: 'b2', contextDigest: 'approved',
      interruptActiveTurn: true,
    });
  });

  it('connects with the token in the fields, replaces it and disconnects', async () => {
    await api.connect({
      kind: 'jira',
      name: 'acme-atlassian-net',
      baseUrl: 'https://acme.atlassian.net',
      fields: { email: 'alex@acme.example', token: 't0k' },
    });
    await api.replaceToken('tc_1', 'n3w');
    await api.disconnect('tc_1');
    expect(http.post).toHaveBeenCalledWith('/api/development/connections', {
      kind: 'jira',
      name: 'acme-atlassian-net',
      baseUrl: 'https://acme.atlassian.net',
      fields: { email: 'alex@acme.example', token: 't0k' },
    });
    expect(http.put).toHaveBeenCalledWith('/api/development/connections/tc_1/credential', {
      token: 'n3w',
    });
    expect(http.delete).toHaveBeenCalledWith('/api/development/connections/tc_1');
  });

  it('starts a sign-in in the browser, follows it, chooses a site and cancels it', async () => {
    await api.startSignIn('jira');
    await api.signInAgain('tc_1');
    await api.signInFlow('f/1');
    await api.chooseSite('f1', 'cloud-2');
    await api.cancelSignIn('f1');
    expect(http.post.mock.calls).toEqual([
      ['/api/development/connections/sign-in', { kind: 'jira' }],
      ['/api/development/connections/tc_1/sign-in'],
      ['/api/development/sign-ins/f1/site', { cloudId: 'cloud-2' }],
    ]);
    expect(http.get).toHaveBeenCalledWith('/api/development/sign-ins/f%2F1');
    expect(http.delete).toHaveBeenCalledWith('/api/development/sign-ins/f1');
  });

  it('loads branches by grant and saves a project with the version it read', async () => {
    await api.scopeBranches('tc/1', 'PAY', { folderToken: 'grant-1' });
    expect(http.post).toHaveBeenCalledWith('/api/development/connections/tc%2F1/scopes/branches', {
      scope: 'PAY', folderToken: 'grant-1',
    });
    await api.saveScope('tc_1', {
      scope: 'PAY',
      folders: [{ folderToken: 'grant-1', baseBranch: 'main' }],
      baseBranch: null,
      defaultAgent: 'codex',
      defaultAccountId: null,
      version: 3,
    });
    expect(http.put).toHaveBeenCalledWith('/api/development/connections/tc_1/scopes', {
      scope: 'PAY',
      folders: [{ folderToken: 'grant-1', baseBranch: 'main' }],
      baseBranch: null,
      defaultAgent: 'codex',
      defaultAccountId: null,
      version: 3,
    });
  });

  it('lists issues by connection, scope, search and cursor, and creates one', async () => {
    await api.issues({ scope: 'mine' });
    await api.issues({ connection: 'tc_1', scope: 'all', q: 'refund', cursor: 'c.1' });
    await api.createMeta('tc_1', 'PAY');
    await api.createSprints('tc_2', 'ORD');
    expect(http.get.mock.calls).toEqual([
      [
        '/api/development/issues',
        { connection: undefined, scope: 'mine', q: undefined, cursor: undefined },
      ],
      ['/api/development/issues', { connection: 'tc_1', scope: 'all', q: 'refund', cursor: 'c.1' }],
      ['/api/development/create-meta', { connection: 'tc_1', scope: 'PAY', includeSprints: false }],
      ['/api/development/create-meta/sprints', { connection: 'tc_2', scope: 'ORD' }],
    ]);
    const request = {
      connection: 'tc_1',
      scope: 'PAY',
      type: '10004',
      summary: 'Refund stays pending',
      description: 'Text',
      images: [],
      fields: { priority: '3' },
    };
    await api.createIssue(request);
    expect(http.post).toHaveBeenCalledWith('/api/development/issues', request);
  });

  it('reads the local preview of the selected issue list', async () => {
    await api.cachedIssues({ connection: 'tc_1', scope: 'unassigned', sort: 'newest', q: 'refund' });
    expect(http.get).toHaveBeenCalledWith('/api/development/issues/cached', {
      connection: 'tc_1', scope: 'unassigned', sort: 'newest', q: 'refund',
    });
  });

  it('reads additional issue fields from the selected connection and key', async () => {
    await api.issueDetails('tc_2', 'acme/api#7');
    expect(http.get).toHaveBeenCalledExactlyOnceWith('/api/development/issue/details', {
      connection: 'tc_2', key: 'acme/api#7',
    });
  });

  it('sends the original request and clarification history to the selected drafting account', async () => {
    const request = { agent: 'codex', accountId: 'acct_1', prompt: 'Simplify the handoff page',
      images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
      clarifications: [{ question: 'Which actions should stay visible?', answer: 'Review and publish.' }] };
    await api.draftIssue(request);
    expect(http.post).toHaveBeenCalledWith('/api/development/issues/draft', request);
  });

  it('reads and applies a status transition for the selected ticket and original status', async () => {
    await api.issueTransitions('tc_2', 'acme/api#7');
    expect(http.get).toHaveBeenCalledWith('/api/development/issue/transitions', {
      connection: 'tc_2', key: 'acme/api#7',
    });
    await api.transitionIssue('tc_2', 'acme/api#7', 'reopen', 'Closed', 'Open');
    expect(http.post).toHaveBeenCalledExactlyOnceWith('/api/development/issue/transitions', {
      connection: 'tc_2', key: 'acme/api#7', id: 'reopen', fromStatus: 'Closed', toStatus: 'Open',
    });
  });

  it('reads and scans agents and changes their accounts', async () => {
    await api.agents();
    await api.scan();
    await api.addAccount('claude-code', 'Work');
    await api.renameAccount('aa_1', 'Personal', 2);
    await api.removeAccount('aa_1', 3);
    await api.makeDefault('aa_1');
    await api.signIn('aa_1');
    await api.accountModels('aa_1');
    await api.accountModels('aa_1', true);
    expect(http.get.mock.calls).toEqual([
      ['/api/development/agents'],
      ['/api/development/agents/accounts/aa_1/models'],
      ['/api/development/agents/accounts/aa_1/models', { refresh: 'true' }],
    ]);
    expect(http.post.mock.calls).toEqual([
      ['/api/development/agents/scan'],
      ['/api/development/agents/claude-code/accounts', { name: 'Work' }],
      ['/api/development/agents/accounts/aa_1/default'],
      ['/api/development/agents/accounts/aa_1/sign-in'],
    ]);
    expect(http.patch).toHaveBeenCalledWith('/api/development/agents/accounts/aa_1', {
      name: 'Personal',
      version: 2,
    });
    expect(http.delete).toHaveBeenCalledWith('/api/development/agents/accounts/aa_1', undefined, {
      version: 3,
    });
  });

  it('plans an install, confirms it by its digest and follows the job', async () => {
    await api.installPlan('copilot', 'update');
    await api.install('copilot', 'update', 'ab'.repeat(32));
    await api.job('job_1', 12);
    await api.cancelJob('job_1');
    expect(http.get.mock.calls).toEqual([
      ['/api/development/agents/copilot/install/plan', { method: 'update' }],
      ['/api/development/jobs/job_1', { after: 12 }],
    ]);
    expect(http.post.mock.calls).toEqual([
      [
        '/api/development/agents/copilot/install',
        { methodId: 'update', confirmDigest: 'ab'.repeat(32) },
      ],
      ['/api/development/jobs/job_1/cancel'],
    ]);
  });

  it('previews a run, starts it, and sends Bypass permissions only with its confirmation', async () => {
    await api.previewRun('tc_1', 'PAY-311');
    await api.previewRun('tc_1', 'PAY-311', 'codex', 'ac_2', ['pf_web', 'pf_docs'], { pf_web: 'release' }, undefined, ['ft_docs']);
    await api.previewRun('tc_1', 'PAY-311', 'codex', 'ac_2', ['pf_web'], undefined, 'pv_1');
    await api.recommendSkills('pv/a');
    await api.startRun({ previewId: 'pv_1', mode: 'edit', branch: 'feature/payments', endpoints: ['default'] });
    await api.startRun({ previewId: 'pv_1', mode: 'bypass', model: 'opus', endpoints: [], images: [], skills: [],
      attachments: ['gr_1', { clipboardPng: 'iVBORw0KGgo=' }] });
    expect(http.post.mock.calls).toEqual([
      ['/api/development/runs/preview', { connection: 'tc_1', key: 'PAY-311' }],
      [
        '/api/development/runs/preview',
        { connection: 'tc_1', key: 'PAY-311', agent: 'codex', accountId: 'ac_2', folderIds: ['pf_web', 'pf_docs'],
          baseBranches: { pf_web: 'release' }, folderTokens: ['ft_docs'] },
      ],
      [
        '/api/development/runs/preview',
        { connection: 'tc_1', key: 'PAY-311', agent: 'codex', accountId: 'ac_2', folderIds: ['pf_web'], from: 'pv_1' },
      ],
      ['/api/development/runs/preview/pv%2Fa/skills'],
      ['/api/development/runs', { previewId: 'pv_1', mode: 'edit', branch: 'feature/payments', endpoints: ['default'] }],
      [
        '/api/development/runs',
        {
          previewId: 'pv_1',
          mode: 'bypass',
          model: 'opus',
          endpoints: [],
          images: [],
          skills: [],
          attachments: [{ token: 'gr_1' }, { clipboardPng: 'iVBORw0KGgo=' }],
          confirm: 'bypass-permissions',
        },
      ],
    ]);
  });

  it('lists, imports and disconnects skill sets by id', async () => {
    const files = [{ path: 'review/SKILL.md', content: 'A skill document.' }];
    await api.skillSets();
    await api.connectSkillSet('Team', files);
    await api.connectGithubSkillSet('Team', 'https://github.com/example/skills');
    await api.disconnectSkillSet('ss/a');
    expect(http.get).toHaveBeenCalledWith('/api/development/skill-sets');
    expect(http.post).toHaveBeenCalledWith('/api/development/skill-sets', { name: 'Team', files });
    expect(http.post).toHaveBeenCalledWith('/api/development/skill-sets/github', { name: 'Team', url: 'https://github.com/example/skills' });
    expect(http.delete).toHaveBeenCalledWith('/api/development/skill-sets/ss%2Fa');
  });

  it('requests a reply suggestion using only the recipient and the current turn or question', async () => {
    await api.suggestReply('run/1', 0, { replySeq: 12 });
    await api.suggestReply('run/1', 2, { questionId: '2@question:checks' });
    expect(http.post.mock.calls).toEqual([
      ['/api/development/runs/run%2F1/reply-suggestion', { agentGeneration: 0, replySeq: 12 }],
      ['/api/development/runs/run%2F1/reply-suggestion', { agentGeneration: 2, questionId: '2@question:checks' }],
    ]);
  });

  it('reads runs and their items, talks to a run and changes it', async () => {
    await api.runs();
    await api.run('run/1');
    await api.runItems('run_1', 42);
    expect(http.get.mock.calls).toEqual([
      ['/api/development/runs'],
      ['/api/development/runs/run%2F1'],
      ['/api/development/runs/run_1/items', { after: 42 }],
    ]);

    await api.sendMessage('run_1', 'Use 3 retries');
    await api.sendMessage('run_1', 'See the log', ['gr_1', 'gr_2'], 2);
    await api.sendMessage('run_1', 'Compare the screenshot to the logs', ['gr_1', { clipboardPng: 'iVBORw0KGgo=' }, 'gr_2'], 2);
    await api.sendMessage('run_1', 'Continue the task', [], 2, { onlyAfterSwitch: true });
    await api.sendMessage('run_1', 'Follow up', ['gr_1'], 2, { resumeIfNeeded: true });
    await api.answer('run_1', 'it_7', '3 times');
    await api.decide('run_1', 'it/8', 'allow_once');
    await api.interruptRun('run_1');
    await api.stopRun('run_1');
    await api.resumeRun('run_1');
    await api.switchAgent({ id: 'run/1', agent: 'claude-code', accountId: 'a1', version: 4 }, 'codex', 'b2');
    await api.discardRun('run_1', 'gaterook/pay-311');
    await api.sendQueuedNow('run_1', 'queued/2');
    await api.removeQueued('run_1', 'queued/3');
    await api.stopSubagent('run_1', 'toolu/4');
    expect(http.delete).toHaveBeenCalledWith('/api/development/runs/run_1/queue/queued%2F3');
    expect(http.post.mock.calls).toEqual([
      ['/api/development/runs/run_1/messages', { text: 'Use 3 retries', agentGeneration: 0 }],
      [
        '/api/development/runs/run_1/messages',
        { text: 'See the log', agentGeneration: 2, attachments: [{ token: 'gr_1' }, { token: 'gr_2' }] },
      ],
      ['/api/development/runs/run_1/messages', {
        text: 'Compare the screenshot to the logs', agentGeneration: 2,
        attachments: [{ token: 'gr_1' }, { clipboardPng: 'iVBORw0KGgo=' }, { token: 'gr_2' }],
      }],
      ['/api/development/runs/run_1/messages', { text: 'Continue the task', agentGeneration: 2, onlyAfterSwitch: true }],
      ['/api/development/runs/run_1/messages', { text: 'Follow up', agentGeneration: 2, resumeIfNeeded: true, attachments: [{ token: 'gr_1' }] }],
      ['/api/development/runs/run_1/answers', { itemId: 'it_7', text: '3 times' }],
      ['/api/development/runs/run_1/permissions/it%2F8', { optionId: 'allow_once' }],
      ['/api/development/runs/run_1/interrupt'],
      ['/api/development/runs/run_1/stop'],
      ['/api/development/runs/run_1/resume'],
      ['/api/development/runs/run%2F1/switch-agent', {
        fromAgent: 'claude-code', fromAccountId: 'a1', version: 4, agent: 'codex', accountId: 'b2',
      }],
      ['/api/development/runs/run_1/discard', { confirm: 'gaterook/pay-311' }],
      ['/api/development/runs/run_1/queue/queued%2F2/send'],
      ['/api/development/runs/run_1/subagents/toolu%2F4/stop'],
    ]);

    await api.configureRun('run_1', { model: 'opus', effort: 'high' });
    await api.configureRun('run_1', { mode: 'bypass' }, 2);
    expect(http.patch.mock.calls).toEqual([
      ['/api/development/runs/run_1', { model: 'opus', effort: 'high', agentGeneration: 0 }],
      ['/api/development/runs/run_1', { mode: 'bypass', agentGeneration: 2, confirm: 'bypass-permissions' }],
    ]);
  });

  it('remembers a permission mode, and confirms Bypass permissions', async () => {
    await api.rememberRunMode('ask');
    await api.rememberRunMode('edit');
    await api.rememberRunMode('bypass');
    expect(http.put.mock.calls).toEqual([
      ['/api/development/runs/mode', { mode: 'ask' }],
      ['/api/development/runs/mode', { mode: 'edit' }],
      ['/api/development/runs/mode', { mode: 'bypass', confirm: 'bypass-permissions' }],
    ]);
  });

  it('reads and saves a connection’s settings for runs', async () => {
    await api.runSettings('tc/1');
    await api.runSettings('tc_1', false);
    await api.saveRunSettings('tc_1', { parts: { comments: false }, startStatus: null });
    expect(http.get).toHaveBeenCalledWith('/api/development/connections/tc%2F1/settings');
    expect(http.get).toHaveBeenCalledWith('/api/development/connections/tc_1/settings', { statuses: false });
    expect(http.put).toHaveBeenCalledWith('/api/development/connections/tc_1/settings', {
      parts: { comments: false },
      startStatus: null,
    });
  });
});

describe('trackerHost', () => {
  it('names a connection by the host people open it at', () => {
    expect(trackerHost('https://acme.atlassian.net')).toBe('acme.atlassian.net');
    expect(trackerHost('https://api.github.com')).toBe('github.com');
    expect(trackerHost('https://github.acme.example/api/v3')).toBe('github.acme.example');
    expect(trackerHost('https://jira.acme.internal:8443/jira')).toBe('jira.acme.internal:8443');
    expect(trackerHost('not a url')).toBe('not a url');
  });
});
