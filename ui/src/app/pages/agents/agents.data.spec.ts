import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../core/api/api-error';
import {
  AgentAccount,
  DevelopmentAgent,
  DevelopmentApi,
  DevelopmentJob,
} from '../../core/api/development.api';
import {
  JOB_POLL_MS,
  addChoice,
  agentStatus,
  checkSummary,
  followJob,
  installFailure,
  scanSummary,
} from './agents.data';

const agent = (id: string, name: string, more: Partial<DevelopmentAgent> = {}) =>
  ({
    id,
    name,
    programs: [id === 'claude-code' ? 'claude' : id],
    program: null,
    state: 'ready',
    version: null,
    minimum: null,
    methods: [],
    interactiveLogin: false,
    maxAccounts: 0,
    accounts: [],
    ...more,
  }) as unknown as DevelopmentAgent;

const CLAUDE = agent('claude-code', 'Claude Code');
const CODEX = agent('codex', 'Codex');
const COPILOT = agent('copilot', 'GitHub Copilot', {
  state: 'tooOld',
  version: '1.0.71',
  minimum: '1.0.88',
});
const ANTIGRAVITY = agent('antigravity', 'Antigravity', {
  programs: ['agy'],
  state: 'missing',
  interactiveLogin: true,
  maxAccounts: 1,
});

const job = (
  state: DevelopmentJob['state'],
  lines: string[],
  last: number,
  more: Partial<DevelopmentJob> = {},
) =>
  ({
    id: 'job_1',
    kind: 'install',
    subject: 'antigravity',
    state,
    exitCode: state === 'running' ? null : state === 'succeeded' ? 0 : 1,
    lines: lines.map((text, i) => ({ seq: last - lines.length + i + 1, text })),
    last,
    startedAt: '2026-10-22T12:30:00Z',
    endedAt: state === 'running' ? null : '2026-10-22T12:30:12Z',
    ...more,
  }) as DevelopmentJob;

describe('agentStatus', () => {
  const acc = (more: Partial<AgentAccount>) => ({ isDefault: false, signedInAs: null, ...more }) as AgentAccount;
  const ready = (...accounts: AgentAccount[]) => agentStatus(agent('codex', 'Codex', { accounts }));

  it('is ready as the default signed-in account, or any signed-in one', () => {
    expect(
      ready(
        acc({ signIn: 'signedIn', signedInAs: 'alex@acme.example', signedInAsVerified: true }),
        acc({ isDefault: true, signIn: 'signedIn', signedInAs: 'alex@home.example', signedInAsVerified: true }),
      ),
    ).toMatchObject({ tone: 'success', label: 'Ready', caption: 'Signed in as alex@home.example' });
  });

  it('is ready when the agent confirms a sign-in without naming the current user', () => {
    expect(ready(acc({ signIn: 'signedIn' }))).toMatchObject({ label: 'Ready', caption: 'Signed in' });
    expect(ready(acc({ signIn: 'signedIn', signedInAs: 'previous-user', signedInAsVerified: false }))).toMatchObject({
      label: 'Ready', caption: 'Signed in',
    });
  });

  it('needs a sign-in only when the agent says its accounts are signed out', () => {
    expect(ready(acc({ signIn: 'notSignedIn' }))).toMatchObject({
      tone: 'info',
      label: 'Sign-in needed',
      caption: 'Found on this computer, not signed in yet',
    });
    expect(ready()).toMatchObject({ label: 'Sign-in needed' });
  });

  it('stays ready when the agent can’t tell, with the stored name not checked', () => {
    expect(ready(acc({ signIn: 'notSignedIn' }), acc({ signIn: 'unknown', signedInAs: 'alex' }))).toMatchObject({
      tone: 'success',
      label: 'Ready',
      caption: 'Signed in as alex (not checked)',
    });
    // A core that doesn't say counts as not known.
    expect(ready(acc({}))).toMatchObject({ label: 'Ready', caption: 'Found on this computer' });
  });
});

describe('scanSummary', () => {
  it('says what was found and what still isn’t ready, as the kit does', () => {
    expect(
      scanSummary([CLAUDE, CODEX, COPILOT, ANTIGRAVITY], [CLAUDE, CODEX, COPILOT, ANTIGRAVITY]),
    ).toBe(
      'Claude Code and Codex found. GitHub Copilot CLI is still 1.0.71, older than GateRook needs, and Antigravity is still not installed.',
    );
  });

  it('drops “still” for what changed with the scan', () => {
    expect(scanSummary([COPILOT], [ANTIGRAVITY])).toBe(
      'GitHub Copilot CLI is 1.0.71, older than GateRook needs.',
    );
  });
});

describe('checkSummary', () => {
  it('answers Check again in the kit’s words', () => {
    expect(checkSummary(COPILOT, COPILOT)).toBe('GitHub Copilot CLI is still 1.0.71.');
    expect(checkSummary(ANTIGRAVITY, ANTIGRAVITY)).toBe('Antigravity is still not installed.');
    expect(
      checkSummary(
        agent('antigravity', 'Antigravity', {
          programs: ['agy'],
          program: '/Users/alex/.local/bin/agy',
          version: '1.5.15',
        }),
        ANTIGRAVITY,
      ),
    ).toBe('GateRook found agy 1.5.15.');
  });
});

describe('addChoice', () => {
  it('offers only agents that can sign another account in here', () => {
    expect(addChoice(CODEX)).toEqual({ enabled: true, description: 'Signs in with ChatGPT' });
    expect(addChoice(COPILOT)).toEqual({
      enabled: false,
      description: 'Update it first: 1.0.71 is too old',
    });
    expect(addChoice(ANTIGRAVITY)).toEqual({
      enabled: false,
      description: 'Not installed on this computer',
    });
    expect(addChoice({ ...ANTIGRAVITY, state: 'ready' })).toEqual({
      enabled: false,
      description: 'Signs in only in a terminal',
    });
  });
});

describe('installFailure', () => {
  it('says how the installer ended and what GateRook finds afterwards', () => {
    expect(installFailure(job('failed', [], 3), ANTIGRAVITY)).toEqual({
      title: 'The installer failed',
      body: "It ended with exit code 1 after 12 s, and GateRook doesn't find agy on this computer.",
    });
    expect(installFailure(job('succeeded', [], 3), COPILOT)).toEqual({
      title: 'The installer left no working program',
      body: 'It ended with exit code 0 after 12 s, and copilot 1.0.71 is older than GateRook needs.',
    });
  });
});

describe('followJob', () => {
  afterEach(() => vi.useRealTimers());

  it('asks for the lines after the last ones every second until the job ends', async () => {
    vi.useFakeTimers();
    const answers = [
      job('running', ['Detecting platform', 'Downloading'], 2),
      job('running', [], 2),
      job('succeeded', ['Installed.'], 3),
    ];
    const api = { job: vi.fn(async () => answers.shift()!) } as unknown as DevelopmentApi;
    const seen: [string, readonly string[]][] = [];
    followJob(api, 'job_1', (j, lines) => seen.push([j.state, lines]));
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([['running', ['Detecting platform', 'Downloading']]]);
    await vi.advanceTimersByTimeAsync(JOB_POLL_MS * 3);
    expect(vi.mocked(api['job']).mock.calls).toEqual([
      ['job_1', 0],
      ['job_1', 2],
      ['job_1', 2],
    ]);
    expect(seen.at(-1)).toEqual(['succeeded', ['Detecting platform', 'Downloading', 'Installed.']]);
    await vi.advanceTimersByTimeAsync(JOB_POLL_MS * 3);
    expect(api['job']).toHaveBeenCalledTimes(3);
  });

  it('ends a job the core forgot as failed, asks again when the core doesn’t answer, and stops when told', async () => {
    vi.useFakeTimers();
    const api = {
      job: vi
        .fn()
        .mockRejectedValueOnce(new Error('offline'))
        .mockRejectedValueOnce(new ApiError('not-found', 404, { title: 'Job not found' })),
    } as unknown as DevelopmentApi;
    const seen: string[] = [];
    followJob(api, 'job_1', (j) => seen.push(j.state));
    await vi.advanceTimersByTimeAsync(JOB_POLL_MS * 2);
    expect(seen).toEqual(['failed']);

    const later = { job: vi.fn(async () => job('running', ['a'], 1)) } as unknown as DevelopmentApi;
    const stop = followJob(later, 'job_2', () => undefined);
    await vi.advanceTimersByTimeAsync(0);
    stop();
    await vi.advanceTimersByTimeAsync(JOB_POLL_MS * 3);
    expect(later.job).toHaveBeenCalledTimes(1);
  });
});
