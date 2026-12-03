import { isApiError } from '../../core/api/api-error';
import {
  AgentAccount,
  DevelopmentAgent,
  DevelopmentApi,
  DevelopmentJob,
} from '../../core/api/development.api';
import { elapsed } from '../../core/time/time-format';
import { clientName } from '../../kit/elements/shared/client-mark';
import { listOf } from '../tasks/trackers.data';

/** An agent's state as the kit shows it: a status, a caption and, for an old or missing program, Update or Install. */
export interface AgentStatus {
  readonly tone: 'success' | 'info' | 'warning' | 'neutral';
  readonly label: string;
  readonly caption: string;
  readonly action: {
    readonly method: 'install' | 'update';
    readonly label: 'Install' | 'Update';
    readonly icon: string;
  } | null;
}

/** The kit's name of an agent ("GitHub Copilot CLI"), else the core's. */
export function agentName(agent: Pick<DevelopmentAgent, 'id' | 'name'>): string {
  const known = clientName(agent.id);
  return known !== agent.id ? known : agent.name;
}

/** What the agent's own status command says of an account; `unknown` too from a core that doesn't say. */
export function signInOf(account: AgentAccount): 'signedIn' | 'notSignedIn' | 'unknown' {
  return account.signIn ?? 'unknown';
}

/** The account an agent works as: the default one if it is signed in, else any signed-in one. */
export function signedInAccount(agent: DevelopmentAgent): AgentAccount | null {
  const ok = (a: AgentAccount) => signInOf(a) === 'signedIn';
  return agent.accounts.find((a) => a.isDefault && ok(a)) ?? agent.accounts.find(ok) ?? null;
}

/** A status check can confirm a sign-in without naming the current user. */
export function signedInLabel(account: AgentAccount): string {
  return account.signedInAsVerified && account.signedInAs ? `Signed in as ${account.signedInAs}` : 'Signed in';
}

export function agentStatus(agent: DevelopmentAgent): AgentStatus {
  const can = (method: 'install' | 'update') => agent.methods.includes(method);
  switch (agent.state) {
    case 'ready': {
      const account = signedInAccount(agent);
      if (account)
        return { tone: 'success', label: 'Ready', caption: signedInLabel(account), action: null };
      // An account the agent can't check isn't a problem: only one it says is signed out needs a sign-in.
      const unknown = agent.accounts.filter((a) => signInOf(a) === 'unknown');
      if (unknown.length) {
        const stored = unknown.find((a) => a.isDefault && a.signedInAs) ?? unknown.find((a) => a.signedInAs);
        return {
          tone: 'success',
          label: 'Ready',
          caption: stored ? `Signed in as ${stored.signedInAs} (not checked)` : 'Found on this computer',
          action: null,
        };
      }
      return {
        tone: 'info',
        label: 'Sign-in needed',
        caption: 'Found on this computer, not signed in yet',
        action: null,
      };
    }
    case 'tooOld':
      return {
        tone: 'warning',
        label: 'Update needed',
        caption: `Version ${agent.version ?? 'unknown'} found, ${agent.minimum ?? 'a newer one'} or later needed`,
        action: can('update')
          ? { method: 'update', label: 'Update', icon: 'circle-arrow-up' }
          : null,
      };
    case 'missing':
      return {
        tone: 'neutral',
        label: 'Not installed',
        caption: 'Not found on this computer',
        action: can('install') ? { method: 'install', label: 'Install', icon: 'download' } : null,
      };
    default:
      return {
        tone: 'neutral',
        label: 'Not checked',
        caption: 'GateRook couldn’t check its program',
        action: null,
      };
  }
}

/** Who makes each agent and what its own sign-in uses, as the kit names them. */
const VENDORS: Record<string, { readonly maker: string; readonly signIn: string }> = {
  'claude-code': { maker: 'Anthropic', signIn: 'claude.ai' },
  codex: { maker: 'OpenAI', signIn: 'ChatGPT' },
  cursor: { maker: 'Cursor', signIn: 'Cursor' },
  copilot: { maker: 'GitHub', signIn: 'GitHub' },
  antigravity: { maker: 'Google', signIn: 'Google' },
};

export function vendor(agent: Pick<DevelopmentAgent, 'id' | 'name'>): {
  readonly maker: string;
  readonly signIn: string;
} {
  return VENDORS[agent.id] ?? { maker: agentName(agent), signIn: agentName(agent) };
}

/** The program as you type it: `claude`, `cursor-agent` (the one found, else the first one looked for). */
export function programName(agent: Pick<DevelopmentAgent, 'program' | 'programs'>): string {
  return agent.program?.split(/[\\/]/).pop() ?? agent.programs[0] ?? '';
}

/** Whether Add account can choose the agent, and the kit's line under it ("Signs in with ChatGPT"). */
export function addChoice(agent: DevelopmentAgent): {
  readonly enabled: boolean;
  readonly description: string;
} {
  switch (agent.state) {
    case 'ready':
      if (agent.interactiveLogin)
        return { enabled: false, description: 'Signs in only in a terminal' };
      if (agent.maxAccounts > 0 && agent.accounts.length >= agent.maxAccounts)
        return { enabled: false, description: 'Keeps one sign-in on this computer' };
      return { enabled: true, description: `Signs in with ${vendor(agent).signIn}` };
    case 'tooOld':
      return {
        enabled: false,
        description: `Update it first: ${agent.version ?? 'this version'} is too old`,
      };
    case 'missing':
      return { enabled: false, description: 'Not installed on this computer' };
    default:
      return { enabled: false, description: 'GateRook couldn’t check its program' };
  }
}

/**
 * What a scan found, in the kit's words: "Claude Code and Codex found. GitHub Copilot CLI is still 1.0.71, older
 * than GateRook needs, and Antigravity is still not installed."
 */
export function scanSummary(
  after: readonly DevelopmentAgent[],
  before: readonly DevelopmentAgent[] | null,
): string {
  const found = after.filter((a) => a.state === 'ready').map(agentName);
  const rest = after
    .filter((a) => a.state !== 'ready')
    .map((a) =>
      notReady(
        a,
        before?.find((b) => b.id === a.id),
        true,
      ),
    );
  const parts: string[] = [];
  if (found.length) parts.push(`${listOf(found)} found.`);
  if (rest.length)
    parts.push(
      `${rest.length > 1 ? `${rest.slice(0, -1).join(', ')}, and ${rest.at(-1)}` : rest[0]}.`,
    );
  return parts.join(' ');
}

/** What Check again found for one agent: "GitHub Copilot CLI is still 1.0.71." */
export function checkSummary(
  after: DevelopmentAgent,
  before: DevelopmentAgent | undefined,
): string {
  return after.state === 'ready'
    ? `GateRook found ${programName(after)} ${after.version ?? ''}`.trimEnd() + '.'
    : `${notReady(after, before, false)}.`;
}

function notReady(a: DevelopmentAgent, before: DevelopmentAgent | undefined, why: boolean): string {
  const still = before?.state === a.state && before.version === a.version;
  const was = still ? 'still ' : '';
  switch (a.state) {
    case 'tooOld':
      return `${agentName(a)} is ${was}${a.version ?? 'an old version'}${why || !still ? ', older than GateRook needs' : ''}`;
    case 'missing':
      return `${agentName(a)} is ${was}not installed`;
    default:
      return `GateRook couldn't check ${agentName(a)}`;
  }
}

/** How long a job ran: "38 s"; empty while it runs or when the core didn't say. */
export function jobTook(job: DevelopmentJob): string {
  return job.startedAt && job.endedAt
    ? elapsed(Date.parse(job.endedAt) - Date.parse(job.startedAt))
    : '';
}

/** How a job ended: "It ended with exit code 1 after 12 s". */
export function jobEnd(job: DevelopmentJob): string {
  const took = jobTook(job);
  const after = took ? ` after ${took}` : '';
  if (job.state === 'timedOut') return `It was stopped${after}: it took too long`;
  if (job.state === 'cancelled') return `It was stopped${after}`;
  return job.exitCode !== null
    ? `It ended with exit code ${job.exitCode}${after}`
    : `It ended${after}`;
}

/** Why an install or update left no working program: the alert of the install dialog's failed step. */
export function installFailure(
  job: DevelopmentJob,
  agent: DevelopmentAgent,
): { readonly title: string; readonly body: string } {
  const bin = programName(agent);
  const left =
    agent.state === 'ready'
      ? `GateRook finds ${bin} ${agent.version ?? ''}`.trimEnd()
      : agent.state === 'tooOld'
        ? `${bin} ${agent.version ?? ''} is older than GateRook needs`.replace(/ +/g, ' ')
        : `GateRook doesn't find ${bin} on this computer`;
  const title =
    job.state === 'succeeded'
      ? 'The installer left no working program'
      : job.state === 'timedOut'
        ? 'The installer took too long'
        : 'The installer failed';
  return { title, body: `${jobEnd(job)}, and ${left}.` };
}

export const JOB_POLL_MS = 1000;
const JOB_LINES = 2000;

/**
 * Follows a job (an installer, a sign-in): asks for its new lines every second until it ends, handing over the job
 * and every line so far (the last 2,000, as the core keeps them). A job the core no longer knows ends as failed; a
 * core that doesn't answer is asked again. Returns the stop: nothing is read or reported after it.
 */
export function followJob(
  api: DevelopmentApi,
  jobId: string,
  update: (job: DevelopmentJob, lines: readonly string[]) => void,
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lines: readonly string[] = [];
  let after = 0;
  const read = async (): Promise<void> => {
    let job: DevelopmentJob | null = null;
    try {
      job = await api.job(jobId, after);
    } catch (e) {
      if (isApiError(e) && e.kind === 'not-found')
        job = {
          id: jobId,
          kind: '',
          subject: '',
          state: 'failed',
          exitCode: null,
          lines: [],
          last: after,
          startedAt: '',
          endedAt: null,
        };
    }
    if (stopped) return;
    if (job) {
      after = job.last;
      lines = [...lines, ...job.lines.map((l) => l.text)].slice(-JOB_LINES);
      update(job, lines);
      if (job.state !== 'running') return;
    }
    timer = setTimeout(() => void read(), JOB_POLL_MS);
  };
  void read();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
