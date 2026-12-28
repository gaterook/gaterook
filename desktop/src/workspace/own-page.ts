// A page of this very GateRook in the browser of a run, for an agent that tests GateRook. It is the page that the person
// has, with their tasks, chats and accounts. What it may ask for is decided here, where neither the page nor the agent
// reaches: it reads, and it changes a ticket once the person has agreed. The rest belongs to the person.
import type { Core } from './core.ts';
import { validateExternalUrl } from './links.ts';
import type { rendererMethods } from './renderer-methods.ts';
import { note, type AgentTab } from './site-agent.ts';
import { shown } from './site-tab.ts';

type Method = (typeof rendererMethods)[number];
type Input = Record<string, unknown>;

/** These only read. What this file does not name is refused, so a new method stays closed until somebody opens it. */
const reads: ReadonlySet<string> = new Set<Method>([
  'agent.list',
  'agent.models',
  'assist.get',
  'context.picture',
  'integration.scopes',
  'integration.status',
  'issue.fields',
  'issue.get',
  'issue.list',
  'issue.picture',
  'issue.resolve',
  'issue.stages',
  'memory.list',
  'memory.read',
  'pull.read',
  'repository.branches',
  'repository.folders',
  'repository.origins',
  'repository.search',
  'review.diff',
  'run.delete.preview',
  'run.items',
  'run.picture',
  'services.refresh',
  'services.status',
  'workspace.snapshot',
]);
/**
 * The person decides about each of these, except for a ticket that the agent has created here. While Autopilot takes
 * tickets, they decide about every change: a ticket then is an order to another agent.
 */
const changes: ReadonlySet<string> = new Set<Method>([
  'comment.create',
  'comment.edit',
  'issue.create',
  'issue.edit',
  'issue.transition',
]);
/** The page asks for these on its own and does without. The agent has done nothing that it should hear about. */
const unasked: ReadonlySet<string> = new Set<Method>(['issue.draft.cancel', 'issue.draft.prepare', 'issue.stages.map', 'workspace.welcome']);

export interface OwnPageOptions {
  readonly core: Pick<Core, 'call'>;
  readonly run: string;
  /** Whether the person still allows the page to the agent of the run. */
  readonly allowed: () => boolean;
  /** Opens a link for the person who has pressed it. False for the agent. */
  readonly open: (tab: AgentTab, address: string) => Promise<boolean>;
}

export class OwnPage {
  private readonly options: OwnPageOptions;
  /** The page remembers its own view. That of the person stays as it is. */
  private readonly view = new Map<string, unknown>();
  /** The tickets that the agent has created here. */
  private readonly created = new Set<string>();

  constructor(options: OwnPageOptions) {
    this.options = options;
  }

  /** Answers the page the way the window is answered. */
  async answer(tab: AgentTab, method: string, input: unknown): Promise<{ value?: unknown; error?: string }> {
    try {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('INVALID_INPUT');
      if (!this.options.allowed()) throw new Error('DENIED');
      const value = await this.perform(tab, method, input as Input);
      if (!this.options.allowed()) throw new Error('DENIED');
      return { value };
    } catch (e) {
      return { error: e instanceof Error && /^[A-Z_]{3,32}$/.test(e.message) ? e.message : 'UNAVAILABLE' };
    }
  }

  private async perform(tab: AgentTab, method: string, input: Input): Promise<unknown> {
    const { core } = this.options;
    switch (method) {
      case 'preferences.save':
        this.view.set(String(input['id']), input['value']);
        return true;
      case 'preferences.get': {
        const id = String(input['id']);
        return this.view.has(id) ? this.view.get(id) : core.call('preferences.get', input);
      }
      case 'draft.save':
        // What the agent types into a message box must not replace what the person has typed there.
        return Number((input['draft'] as Input | undefined)?.['revision'] ?? 0) + 1;
      case 'usage.refresh':
        // It starts the AI apps, and the window of the person does that already.
        return false;
      case 'link.open':
        return this.follow(tab, input);
    }
    if (reads.has(method)) return core.call(method as Method, input);
    if (changes.has(method)) return this.change(tab, method as Method, input);
    if (!unasked.has(method))
      note(tab, `The page asked for ${method}. Only the developer can do that, so nothing was done. That is no fault of the work.`);
    throw new Error('AGENT_PAGE');
  }

  private async change(tab: AgentTab, method: Method, input: Input): Promise<unknown> {
    const { core, allowed } = this.options;
    const own = method !== 'issue.create' && this.created.has(String(input['id']));
    if (!own || (await this.taken())) await this.consent(tab, method, input);
    if (!allowed()) throw new Error('DENIED');
    // Exactly what the person was asked about.
    const value = await core.call(method, input);
    if (method === 'issue.create') this.created.add(String((value as { id?: unknown }).id));
    return value;
  }

  /** Autopilot begins a ticket by itself, with whatever it says by then. */
  private async taken(): Promise<boolean> {
    const { on, level } = (await this.options.core.call('assist.get', {})) as { on?: boolean; level?: string };
    return !!on && level === 'autopilot';
  }

  /** Returns once the person has agreed to this change in the conversation. */
  private async consent(tab: AgentTab, method: Method, input: Input): Promise<void> {
    const { core, run } = this.options;
    const asked = core.call('private.page.ask', { id: run, method, input }) as Promise<{ change: string }>;
    tab.asking = asked.catch(() => undefined);
    const { change } = await asked;
    note(tab, 'GateRook asks the developer about this change now. Your next action waits for the answer.');
    for (;;) {
      const { answer } = (await core.call('private.page.wait', { id: run, change })) as { answer: string };
      if (answer === 'approved') return;
      if (answer !== 'denied') continue;
      // The agent can be waiting in its next action, which has not reached the tab yet.
      tab.notes.push('The developer did not agree to the change, so nothing was changed. Do not try it again unless they bring it up.');
      throw new Error('CANCELLED');
    }
  }

  private async follow(tab: AgentTab, input: Input): Promise<unknown> {
    const address = validateExternalUrl(input['url']);
    if (!address) throw new Error('INVALID_INPUT');
    const { core, open } = this.options;
    const ticket = await core.call('issue.resolve', { url: address }).catch(() => null);
    const id = (ticket as { id?: string } | null)?.id;
    if (id) return { ticket: id };
    if (!(await open(tab, address)))
      note(tab, `The page asked the browser of the system to open ${shown(address)}. GateRook did not open it for you.`);
    return { opened: true };
  }
}
