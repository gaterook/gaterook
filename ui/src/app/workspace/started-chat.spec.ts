import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from './icons';
import type { Agent, Choice, Message, Run, Snapshot, Subagent } from './model';
import { Workspace } from './workspace';

type Reply = { value: unknown } | { error: string };

const catalog = {
  models: ['gpt-6-sol', 'gpt-6-luna'],
  modelLabels: { 'gpt-6-sol': 'Sol 6', 'gpt-6-luna': 'Luna 6' },
  efforts: ['low', 'high'],
  defaultModel: 'gpt-6-sol',
  fastModels: ['gpt-6-sol', 'gpt-6-luna'],
  ultraModels: ['gpt-6-luna'],
};
const app = (id: string, name: string, over: Partial<Agent> = {}): Agent => ({
  id,
  name,
  installed: true,
  ready: true,
  canSignIn: false,
  connected: true,
  desktop: true,
  runner: name + ' CLI',
  account: 'work@example.com',
  ...over,
});
const claude = (over: Partial<Agent> = {}) =>
  app('claude-desktop', 'Claude Desktop', {
    models: ['opus', 'haiku'],
    modelLabels: { opus: 'Opus 9', haiku: 'Haiku 9' },
    modelEfforts: { opus: ['high', 'max'], haiku: [] },
    efforts: ['high'],
    defaultModel: 'opus',
    ultraModels: ['opus'],
    ...over,
  });
const started = (over: Partial<Run> = {}): Run => ({
  id: 'r1',
  title: 'Explain the parser',
  ticket: '',
  linked: '',
  project: '',
  agent: 'codex',
  model: 'gpt-6-sol',
  effort: 'low',
  mode: 'manual',
  status: 'In review',
  revision: 7,
  branch: '',
  base: '',
  repository: '',
  tokens: 0,
  updated: '2026-01-01T00:00:00Z',
  ...over,
});

describe('A started chat', () => {
  const previous = location.href;
  const agentButton = '[aria-controls="studio-agent"]';
  const modelButton = '#studio-model-picker';
  const effort = '[aria-controls="studio-model-picker-effort"]';
  const permissions = '[aria-controls="pick-mode"]';
  let snapshot: Snapshot;
  let apps: Agent[];
  let messages: Message[];
  let subagents: Subagent[] | undefined;
  let configure: ReturnType<typeof vi.fn<(input: object) => Promise<Reply>>>;

  /** Changes the run as the core does. A turn in progress keeps its app until it ends. */
  const apply = (input: Partial<Run>) => {
    const [run] = snapshot.runs;
    const {
      id: _id,
      revision: _revision,
      mode,
      agent = run.next?.agent ?? run.agent,
      ...how
    } = input;
    const next: Run = { ...run, revision: run.revision + 1, accountMismatch: undefined };
    if (mode) next.mode = mode;
    else if (agent !== run.agent && ['Running', 'Needs you'].includes(run.status))
      next.next = { agent, ...how } as Choice;
    else Object.assign(next, { agent, ...how, next: undefined });
    snapshot = { ...snapshot, runs: [next] };
    return next;
  };

  beforeEach(() => {
    apps = [app('codex', 'Codex', catalog), claude()];
    messages = [
      { role: 'You', text: 'Explain the parser' },
      { role: 'codex', text: 'It reads tokens.' },
    ];
    subagents = undefined;
    configure = vi.fn(async (input) => ({ value: apply(input) }));
    const nothing = { present: false, code: 'NONE', schema: 0, services: 0, disabled: 0 };
    snapshot = {
      started: true,
      connected: { codex: true, 'claude-desktop': true },
      folders: {},
      runs: [started()],
      projects: [],
      assignments: {},
      drafts: {},
      migration: { ...nothing, trackers: 0, accounts: 0, runs: 0 },
    };
    const ok = (value: unknown) => async () => ({ value });
    window.workspace = {
      'workspace.snapshot': async () => ({ value: snapshot }),
      'agent.list': async (input) => {
        const id = 'id' in input ? input.id : '';
        return {
          value: apps
            .filter((a) => !id || a.id === id)
            .map((a) => ({ modelsCheckedAt: Date.now(), ...a })),
        };
      },
      'preferences.get': ok(null),
      'services.status': ok({ state: 'offline', count: 0, message: 'Offline' }),
      'integration.status': ok([]),
      'issue.list': ok({ issues: [], partial: false }),
      'draft.save': ok(1),
      'agent.effort': ok(true),
      'run.configure': configure,
      'run.items': async () => ({
        value: { run: snapshot.runs[0], messages, questions: null, plan: null, subagents },
      }),
    };
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    TestBed.configureTestingModule({ imports: [Workspace], providers: [workspaceIcons()] });
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    document.body.replaceChildren();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete window.workspace;
    history.replaceState(null, '', previous);
  });

  async function open() {
    history.replaceState(null, '', '#chat/r1');
    const fixture = TestBed.createComponent(Workspace);
    const root = fixture.componentInstance;
    const host: HTMLElement = fixture.nativeElement;
    document.body.append(host);
    const settled = (check: () => void) =>
      vi.waitFor(() => {
        fixture.detectChanges();
        check();
      });
    const get = <T extends HTMLElement = HTMLButtonElement>(selector: string) =>
      host.querySelector<T>(selector)!;
    const click = (selector: string) => {
      get(selector).click();
      fixture.detectChanges();
    };
    const text = (selector: string) => get(selector)?.textContent?.replace(/\s+/g, ' ').trim();
    const sheet = () => host.querySelector<HTMLDialogElement>('dialog.gw-dialog:not([gwDialog])')!;
    const said = (selector: string) =>
      sheet().querySelector(selector)?.textContent?.replace(/\s+/g, ' ').trim();
    /** Opens the menu of agents and picks one by its name and account. */
    const pick = (label: string) => {
      click(agentButton);
      [...host.querySelectorAll<HTMLElement>('#studio-agent [role^="menuitem"]')]
        .find((item) => item.textContent?.includes(label))!
        .click();
      fixture.detectChanges();
    };
    await settled(() => {
      expect(root.apps).toHaveLength(apps.length);
      expect(root.scanning).toBe(false);
      expect(root.thread).toBeTruthy();
    });
    return { fixture, root, host, settled, get, click, text, pick, sheet, said };
  }
  const nextMessage = { agent: 'claude-desktop', model: '', effort: '', fast: false, ultra: false };

  describe('takes another agent', () => {
    it('at once, and says that it reads the conversation first', async () => {
      snapshot.savedEfforts = { 'claude-desktop': 'high' };
      const { settled, get, text, pick, sheet, root } = await open();
      const placeholder = () => get<HTMLTextAreaElement>('#prompt').placeholder;
      expect(text(agentButton)).toBe('Codex');
      expect(get(agentButton).title).toBe('Codex · work@example.com');
      expect(placeholder()).toBe('Message Codex or press Enter to continue…');
      pick('Claude Desktop');
      expect(sheet().open).toBe(false);
      // Its default model comes with the level last chosen for it.
      await settled(() => expect(text(agentButton)).toBe('Claude Desktop'));
      expect(text(modelButton)).toBe('Model and effort: Opus 9 · High');
      expect(placeholder()).toBe('Message Claude Desktop. It reads this conversation first…');
      await settled(() => expect(root.busy).toBe(false));
      expect(configure).toHaveBeenCalledExactlyOnceWith({
        id: 'r1',
        revision: 7,
        ...nextMessage,
        effort: 'high',
      });
      // Nothing has left the computer yet, so the person can still go back.
      pick('Codex');
      await settled(() => expect(placeholder()).toBe('Message Codex or press Enter to continue…'));
      await settled(() => expect(configure).toHaveBeenCalledTimes(2));
    });

    it('or stays with the current one', async () => {
      messages[0].files = ['notes.md'];
      const { host, get, pick, sheet, settled } = await open();
      const checked = () => host.querySelector('#studio-agent [aria-checked="true"]')?.textContent;
      expect(checked()).toContain('Codex');
      pick('Codex');
      expect(sheet().open).toBe(false);
      expect(configure).not.toHaveBeenCalled();
      // The conversation names the files of earlier messages, and their contents are gone.
      pick('Claude Desktop');
      await settled(() =>
        expect(get<HTMLTextAreaElement>('#prompt').placeholder).toBe(
          'Message Claude Desktop. It reads this conversation first, without its files…',
        ),
      );
    });

    it('during a turn, which its own agent finishes', async () => {
      snapshot.runs = [started({ status: 'Running' })];
      const { root, settled, get, click, text, pick } = await open();
      pick('Claude Desktop');
      await settled(() => expect(root.run?.next?.agent).toBe('claude-desktop'));
      expect(text(agentButton)).toBe('Claude Desktop');
      expect(get(modelButton).title).toBe('Changes apply after this turn');
      expect(root.run?.agent).toBe('codex');
      // Another choice of model is for the agent that comes next.
      click(modelButton);
      click(`${modelButton}-models [data-value="haiku"]`);
      await settled(() =>
        expect(root.run?.next).toMatchObject({ agent: 'claude-desktop', model: 'haiku' }),
      );
      expect(text(modelButton)).toBe('Model: Haiku 9');
      // An answer still goes to the agent that asks.
      const [run] = snapshot.runs;
      snapshot = { ...snapshot, runs: [{ ...run, status: 'Needs you', revision: 20 }] };
      window.workspace!['run.items'] = async () => ({
        value: {
          run: snapshot.runs[0],
          messages,
          questions: [{ id: 'q', title: 'Which file?', options: [] }],
          plan: null,
        },
      });
      await root.poll();
      await settled(() =>
        expect(get<HTMLTextAreaElement>('#prompt').placeholder).toBe('Message Codex…'),
      );
    });

    it('after connecting it', async () => {
      delete snapshot.connected['claude-desktop'];
      apps[1] = claude({ connected: false });
      const connect = vi.fn(async (_input: object) => {
        snapshot.connected['claude-desktop'] = true;
        apps[1] = claude();
        return { value: apps[1] };
      });
      window.workspace!['agent.connect'] = connect;
      const { root, settled, click, text, pick, sheet, said, get } = await open();
      pick('Claude Desktop');
      expect(connect).not.toHaveBeenCalled();
      expect(said('.gw-dialog__title')).toBe('Connect and switch agent?');
      expect(text('#confirm-agent')).toBe('Connect and switch');
      // The window connects an app only for a press on a button that names both.
      expect({ ...get('#confirm-agent').dataset }).toEqual({
        agentId: 'claude-desktop',
        agentAction: 'connect',
      });
      click('#confirm-agent');
      await settled(() => expect(text(agentButton)).toBe('Claude Desktop'));
      expect(connect).toHaveBeenCalledExactlyOnceWith({ id: 'claude-desktop' });
      expect(configure).toHaveBeenCalledExactlyOnceWith({ id: 'r1', revision: 7, ...nextMessage });
      expect(sheet().open).toBe(false);
      await vi.waitFor(() => expect(document.activeElement).toBe(get('#prompt')));
      expect(root.pickerNotice).toBeUndefined();
    });

    it('that needs a sign-in, right after it', async () => {
      delete snapshot.connected['claude-desktop'];
      apps[1] = claude({ connected: false, ready: false, canSignIn: true, account: '' });
      let finish!: () => void;
      window.workspace!['agent.connect'] = () =>
        new Promise((resolve) => {
          finish = () => {
            snapshot.connected['claude-desktop'] = true;
            apps[1] = claude();
            resolve({ value: apps[1] });
          };
        });
      const { settled, click, text, pick, sheet, said } = await open();
      pick('Claude Desktop');
      expect(sheet().open).toBe(false);
      expect(text('#app-needed')).toContain('Signing in… Follow the steps in your browser.');
      expect(text(agentButton)).toBe('Codex');
      finish();
      await settled(() => expect(text(agentButton)).toBe('Claude Desktop'));
      expect(sheet().open).toBe(false);
    });

    it('and goes back to the old one when the core refuses', async () => {
      configure.mockResolvedValue({ error: 'DENIED' });
      const { root, settled, click, text, pick } = await open();
      pick('Claude Desktop');
      await settled(() => expect(root.error).toContain('Access denied'));
      expect(text(agentButton)).toBe('Codex');
      expect(text(modelButton)).toBe('Model and effort: Sol 6 · Low');
    });
  });

  it('goes on with the connected account instead of the one it began with', async () => {
    snapshot.runs = [started({ accountMismatch: true })];
    const { host, settled, get, click, text, pick, said, root } = await open();
    expect(text('#app-needed')).toContain(
      'Switch back to the original account, or choose an agent',
    );
    expect(text(agentButton)).toBe('Choose app');
    expect([get('#send').disabled, get(permissions).disabled]).toEqual([true, true]);
    expect(host.querySelector(modelButton)).toBeNull();
    expect(host.querySelector('#studio-agent [aria-checked="true"]')).toBeNull();
    pick('Codex · work@example.com');
    await settled(() => expect(host.querySelector('#app-needed')).toBeNull());
    expect(configure).toHaveBeenCalledExactlyOnceWith({
      id: 'r1',
      revision: 7,
      ...nextMessage,
      agent: 'codex',
    });
    expect(text(agentButton)).toBe('Codex');
    expect(get('#send').disabled).toBe(false);
    expect(root.run?.accountMismatch).toBeUndefined();
  });

  it('offers to connect its own agent again', async () => {
    delete snapshot.connected['codex'];
    apps[0] = app('codex', 'Codex', { ...catalog, connected: false });
    window.workspace!['agent.connect'] = async () => {
      snapshot.connected['codex'] = true;
      apps[0] = app('codex', 'Codex', catalog);
      return { value: apps[0] };
    };
    const { host, settled, click, text, sheet } = await open();
    expect(text('#app-needed')).toBe('Codex · work@example.com is disconnected Reconnect');
    click('#app-needed button');
    await settled(() => expect(host.querySelector('#app-needed')).toBeNull());
    expect(sheet().open).toBe(false);
    expect(configure).not.toHaveBeenCalled();
    expect(text(agentButton)).toBe('Codex');
  });

  describe('changes the settings of the next message', () => {
    it.each(['Running', 'Needs you'])('at any time and shows them at once: %s', async (status) => {
      snapshot.runs = [started({ status })];
      let answer!: () => void;
      configure.mockImplementation(async (input) => {
        await new Promise<void>((resolve) => (answer = resolve));
        return { value: apply(input) };
      });
      const { root, fixture, settled, get, click, text } = await open();
      root.draft.text = 'Then add a test';
      expect(text(modelButton)).toBe('Model and effort: Sol 6 · Low');
      expect(get(modelButton).title).toBe('Changes apply after this turn');
      get(modelButton).focus();
      click(modelButton);
      // Reading the turn as it goes on leaves the menu open.
      snapshot = { ...snapshot, runs: [{ ...snapshot.runs[0], revision: 8 }] };
      await root.poll();
      fixture.detectChanges();
      expect(get(modelButton).getAttribute('aria-expanded')).toBe('true');
      click(`${modelButton}-models [data-value="gpt-6-luna"]`);
      click(modelButton);
      click(effort);
      click(`${modelButton}-effort [data-value="high"]`);
      expect(text(modelButton)).toBe('Model and effort: Luna 6 · High');
      // The model takes the level of the run along. The level chosen after it follows once the first change is saved.
      await vi.waitFor(() => expect(configure).toHaveBeenCalledOnce());
      expect(configure).toHaveBeenLastCalledWith({
        id: 'r1',
        revision: 8,
        model: 'gpt-6-luna',
        effort: 'low',
        fast: false,
        ultra: false,
      });
      // Saving it keeps the focus on the picker and the message box open for typing.
      expect(document.activeElement).toBe(get(modelButton));
      expect(get(modelButton).disabled).toBe(false);
      expect(get<HTMLTextAreaElement>('#prompt').readOnly).toBe(false);
      expect(get('#send').disabled).toBe(false);
      // What the core still has does not come back in between.
      await root.poll();
      fixture.detectChanges();
      expect(text(modelButton)).toBe('Model and effort: Luna 6 · High');
      answer();
      // The level follows with the revision that the first change made.
      await vi.waitFor(() => expect(configure).toHaveBeenCalledTimes(2));
      expect(configure).toHaveBeenLastCalledWith({
        id: 'r1',
        revision: 9,
        model: 'gpt-6-luna',
        effort: 'high',
        fast: false,
        ultra: false,
      });
      expect(text(modelButton)).toBe('Model and effort: Luna 6 · High');
      answer();
      await settled(() => expect(root.run).toMatchObject({ model: 'gpt-6-luna', effort: 'high' }));
      expect(text(modelButton)).toBe('Model and effort: Luna 6 · High');
    });

    it('with the modes of the model', async () => {
      const { settled, root, host, get, click, text } = await open();
      const toggle = (name: string) =>
        [...host.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')].find((item) =>
          item.textContent.includes(name),
        )!;
      click(modelButton);
      click(effort);
      expect(toggle('Ultra mode').getAttribute('aria-disabled')).toBe('true');
      expect(toggle('Ultra mode').textContent).toContain('Not available for Sol 6.');
      toggle('Fast mode').click();
      await settled(() => expect(root.run?.fast).toBe(true));
      expect(text(modelButton)).toBe('Model and effort: Sol 6 · Low · Fast');
      expect(get(modelButton).getAttribute('aria-expanded')).toBe('true');
      // Another model takes the level along. Fast stays with the one it was for.
      click(`${modelButton}-models [data-value="gpt-6-luna"]`);
      expect(get(modelButton).getAttribute('aria-expanded')).toBe('false');
      click(modelButton);
      expect(toggle('Fast mode').getAttribute('aria-checked')).toBe('false');
      click(effort);
      toggle('Ultra mode').click();
      await settled(() => expect(root.run?.ultra).toBe(true));
      expect(configure.mock.calls.map(([input]) => input)).toEqual([
        { id: 'r1', revision: 7, model: 'gpt-6-sol', effort: 'low', fast: true, ultra: false },
        { id: 'r1', revision: 8, model: 'gpt-6-luna', effort: 'low', fast: false, ultra: false },
        { id: 'r1', revision: 9, model: 'gpt-6-luna', effort: 'low', fast: false, ultra: true },
      ]);
      expect(text(modelButton)).toBe('Model and effort: Luna 6 · Low · Ultra mode');
      await settled(() => expect(root.busy).toBe(false));
    });

    it('and shows the old ones again when the core refuses', async () => {
      snapshot.runs = [started({ status: 'Running' })];
      configure.mockResolvedValue({ error: 'DENIED' });
      const { root, settled, text } = await open();
      root.chooseModel(root.app!, 'gpt-6-luna');
      await settled(() => expect(root.error).toContain('Access denied'));
      expect(configure).toHaveBeenCalledOnce();
      expect(text(modelButton)).toBe('Model and effort: Sol 6 · Low');
      expect(root.draft).toMatchObject({ model: 'gpt-6-sol', effort: 'low' });
      expect(root.busy).toBe(false);
    });

    it('including the approvals during a turn, which wait for the answer', async () => {
      snapshot.runs = [started({ status: 'Running' })];
      let answer!: (reply: Reply) => void;
      configure.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
      const { settled, host, get, click, text } = await open();
      const checked = () =>
        host.querySelector('#pick-mode [aria-checked="true"]')?.getAttribute('data-value');
      const choose = () => {
        click(permissions);
        click('#pick-mode [data-value="auto"]');
      };
      choose();
      await vi.waitFor(() =>
        expect(configure).toHaveBeenLastCalledWith({ id: 'r1', revision: 7, mode: 'auto' }),
      );
      expect(text(permissions)).toBe('Manual');
      // The person declined in the system window.
      answer({ error: 'CANCELLED' });
      await settled(() => expect(checked()).toBe('manual'));
      expect(host.querySelector('.gw-alert')).toBeNull();
      choose();
      await vi.waitFor(() => expect(configure).toHaveBeenCalledTimes(2));
      answer({ value: apply({ mode: 'auto' }) });
      await settled(() => expect(text(permissions)).toBe('Auto'));
      expect(checked()).toBe('auto');
      expect(get(permissions).disabled).toBe(false);
      click(permissions);
      click('#pick-mode [data-value="bypass"]');
      await vi.waitFor(() =>
        expect(configure).toHaveBeenLastCalledWith(
          expect.objectContaining({ id: 'r1', mode: 'bypass' }),
        ),
      );
      answer({ value: apply({ mode: 'bypass' }) });
      await settled(() => expect(text(permissions)).toBe('Bypass'));
      expect(checked()).toBe('bypass');
    });
  });

  describe('that waits for GRAI', () => {
    const request = { id: 'Q1', connection: 'orders-dev', tool: 'sql_execute', change: true };
    const exact = {
      ...request,
      environment: 'dev',
      endpoint: 'default',
      text: 'DELETE FROM carts;',
    };
    const again = {
      id: 'again-Q1',
      title:
        'Should I ask for your approval again?\nThe request expired at 14:29. Nothing ran on orders-dev.',
      options: ['Ask again', 'Leave it as it is'],
      details: ['You review the same change with a new deadline.', ''],
    };
    let thread: object;
    let send: ReturnType<typeof vi.fn<(input: object) => Promise<Reply>>>;
    let answer: ReturnType<typeof vi.fn<(input: object) => Promise<Reply>>>;

    beforeEach(() => {
      const since = '2026-01-01T00:00:00Z';
      snapshot.runs = [started({ status: 'Needs you', waits: { since, request } })];
      thread = { questions: null, request: exact, decisions: {} };
      send = vi.fn(async () => ({ value: snapshot.runs[0] }));
      answer = vi.fn(async () => ({ value: snapshot.runs[0] }));
      window.workspace!['run.send'] = send;
      window.workspace!['run.answer'] = answer;
      window.workspace!['run.items'] = async () => ({
        value: { run: snapshot.runs[0], messages, plan: null, subagents, ...thread },
      });
    });
    const main = (host: HTMLElement) =>
      Array.from(
        host.querySelectorAll(
          '#thread .gw-btn--primary, #composer [type="submit"].gw-btn--primary',
        ),
        (button) => button.textContent!.trim() || button.getAttribute('aria-label'),
      );

    it('takes a message along, which approves nothing', async () => {
      const { root, host, settled, get } = await open();
      await settled(() => expect(host.querySelector('#agent-request')).not.toBeNull());
      // The conversation has one main button, and it leads to GRAI.
      expect(main(host)).toEqual(['Review in GRAI']);
      expect(host.querySelector('#questions, #review-actions')).toBeNull();
      expect(get('#send').getAttribute('aria-label')).toBe('Queue message');
      root.draft.text = 'Approved, go ahead';
      await root.send();
      expect(send).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: 'r1', text: 'Approved, go ahead', queue: true }),
      );
      expect(answer).not.toHaveBeenCalled();
      await settled(() => expect(host.querySelector('#agent-request')).not.toBeNull());
      // A file goes along, and the message says so while it waits.
      root.files.push({ id: 'f1', name: 'notes.md' } as (typeof root.files)[number]);
      root.draft.text = 'See this file';
      await root.poll();
      await settled(() => expect(get('#send').disabled).toBe(false));
      await root.send();
      expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'See this file', files: ['f1'], queue: true }));
      expect([root.error, root.files]).toEqual(['', []]);
    });

    it('asks its own question first', async () => {
      const ask = { id: 'ask-1', title: 'Which cart?', options: ['All', 'Old ones'] };
      const [run] = snapshot.runs;
      snapshot.runs = [{ ...run, waits: { ...run.waits!, question: 'Which cart?' } }];
      thread = { ...thread, questions: [ask] };
      const { root, host, settled, get } = await open();
      await settled(() => expect(host.querySelector('#agent-question')).not.toBeNull());
      expect(host.querySelector('.gw-approval-request')).toBeNull();
      expect(get('#send').getAttribute('aria-label')).toBe('Send answer');
      root.draft.text = 'Only empty ones';
      await root.send();
      expect(answer).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: 'r1', answers: { 'ask-1': 'Only empty ones' } }),
      );
      expect(send).not.toHaveBeenCalled();
    });

    it('shows a long question from its start, until the person goes on to its end', async () => {
      const [run] = snapshot.runs;
      snapshot.runs = [{ ...run, waits: { ...run.waits!, question: 'Which cart?' } }];
      thread = {
        ...thread,
        questions: [{ id: 'ask-1', title: 'Which cart?', options: ['All', 'Old ones'] }],
      };
      const { root, host, settled, get } = await open();
      await settled(() => expect(host.querySelector('#agent-question')).not.toBeNull());
      const chat = get('#thread');
      const card = get('#agent-question').closest<HTMLElement>('.gw-card')!;
      Object.defineProperties(chat, { scrollHeight: { value: 900 }, clientHeight: { value: 300 } });
      Object.defineProperty(card, 'offsetHeight', { value: 500 });
      card.scrollIntoView = () => (chat.scrollTop = 380);
      const follow = async (top: number) => {
        root.toEnd();
        root.change.markForCheck();
        await settled(() => expect(chat.scrollTop).toBe(top));
      };
      await follow(380);
      // The message box grows, and the question stays.
      await follow(380);
      // The messages above it load, and the browser keeps the question in its place.
      Object.defineProperty(card, 'offsetTop', { value: 62, configurable: true });
      chat.scrollTop = 442;
      await follow(380);
      chat.scrollTop = 600;
      await follow(900);
    });

    it('asks what to do about a request that expired, and takes any other message', async () => {
      const [run] = snapshot.runs;
      snapshot.runs = [
        { ...run, waits: { since: run.waits!.since, question: again.title.split('\n')[0] } },
      ];
      thread = { questions: [again], request: null, decisions: { Q1: 'expired' } };
      const { root, host, settled, get, text } = await open();
      await settled(() => expect(host.querySelector('#agent-question')).not.toBeNull());
      expect(text('#questions')).toContain(
        'The request expired at 14:29. Nothing ran on orders-dev.',
      );
      expect(host.querySelector('a[href^="#grai/"]')).toBeNull();
      expect(get('#send').getAttribute('aria-label')).toBe('Send message');
      const [ask] = Array.from(host.querySelectorAll<HTMLElement>('#questions button'));
      ask.click();
      await settled(() => expect(root.busy).toBe(false));
      expect(answer).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: 'r1', answers: { 'again-Q1': 'Ask again' } }),
      );
      root.draft.text = 'Skip it and write the report';
      await root.send();
      expect(send).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ text: 'Skip it and write the report', queue: false }),
      );
      expect(answer).toHaveBeenCalledOnce();
    });
  });

  describe('while the agent works', () => {
    const line = '#agent-working';
    let send: ReturnType<typeof vi.fn<(input: object) => Promise<Reply>>>;
    let stop: ReturnType<typeof vi.fn<(input: object) => Promise<Reply>>>;
    /** The core reports another state of the run. */
    const report = (over: Partial<Run>) => {
      const [run] = snapshot.runs;
      snapshot = { ...snapshot, runs: [{ ...run, revision: run.revision + 1, ...over }] };
      return { value: snapshot.runs[0] };
    };
    const press = (button: HTMLElement, detail = 1) =>
      button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail }));
    const write = (box: HTMLTextAreaElement, words: string) => {
      box.value = words;
      box.dispatchEvent(new Event('input'));
    };

    beforeEach(() => {
      snapshot.runs = [started({ status: 'Running' })];
      send = vi.fn(async () => report({ status: 'Running' }));
      stop = vi.fn(async () => report({ status: 'Stopped' }));
      window.workspace!['run.send'] = send;
      window.workspace!['run.stop'] = stop;
    });

    it('says so at the end of the conversation until the agent ends or asks', async () => {
      const { root, host, settled, get, text } = await open();
      await settled(() => expect(text(line)).toBe('Codex is working'));
      expect(host.querySelector('#thread .studio-working .gw-spinner')).toBeTruthy();
      // Nothing stands on the message box meanwhile.
      expect(host.querySelector('#next-step .gw-card')).toBeNull();
      const transcript = get('gw-transcript');
      const { DOCUMENT_POSITION_FOLLOWING: after } = Node;
      expect(transcript.compareDocumentPosition(get(line)) & after).toBeTruthy();
      for (const status of ['Needs you', 'In review', 'Stopped', 'Failed', 'Interrupted']) {
        report({ status });
        await root.poll();
        await settled(() => expect(host.querySelector(line)).toBeNull());
        report({ status: 'Running' });
        await root.poll();
        await settled(() => expect(host.querySelector(line)).toBeTruthy());
      }
      // The agent of the next message is another one. This turn is still the first one's.
      report({ next: nextMessage });
      await root.poll();
      await settled(() => expect(root.run?.next?.agent).toBe('claude-desktop'));
      expect(text(line)).toBe('Codex is working');
      // The plan of the agent says how far it is.
      report({ steps: { done: 1, total: 4, now: 'Read the failing test' } });
      await root.poll();
      await settled(() => expect(text(line)).toBe('Codex is working · step 2 of 4 Read the failing test'));
    });

    it('offers Stop in place of Send until the person writes something, and then beside the working agent', async () => {
      const { host, settled, get } = await open();
      const button = get('#send');
      const box = get<HTMLTextAreaElement>('#prompt');
      const offers = (name: string, icon: string, main: boolean) =>
        settled(() => {
          expect(button.getAttribute('aria-label')).toBe(name);
          expect(button.querySelector(`svg.lucide-${icon}`)).toBeTruthy();
          expect(button.classList.contains('gw-btn--primary')).toBe(main);
          expect(button.disabled).toBe(false);
        });
      const beside = () => host.querySelector<HTMLElement>('#thread #agent-stop');
      await offers('Stop', 'circle-stop', false);
      expect(button.title).toBe('Stop');
      expect(beside()).toBeNull();
      write(box, 'Then add a test');
      await offers('Queue message', 'arrow-up', true);
      expect(beside()).not.toBeNull();
      write(box, ' \n');
      await offers('Stop', 'circle-stop', false);
      expect(beside()).toBeNull();
      // It stays the same button, so the keyboard does not lose its place.
      expect(get('#send')).toBe(button);
      // The words wait in the message box when the person stops the agent that works.
      write(box, 'Then add a test');
      await offers('Queue message', 'arrow-up', true);
      beside()!.click();
      await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
      await offers('Send message', 'arrow-up', false);
      expect(box.value).toBe('Then add a test');
    });

    it('stops the agent with one press and never with Enter', async () => {
      const { root, host, settled, get } = await open();
      const button = get('#send');
      await settled(() => expect(button.getAttribute('aria-label')).toBe('Stop'));
      get('#prompt').dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }),
      );
      await root.send();
      expect(stop).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      // The person keeps the agent working in the window that asks. That is no error.
      stop.mockResolvedValueOnce({ error: 'CANCELLED' });
      press(button);
      await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
      await settled(() => expect(button.getAttribute('aria-label')).toBe('Stop'));
      expect(root.error).toBe('');
      const { revision } = snapshot.runs[0];
      press(button);
      press(button, 2);
      await settled(() => expect(button.getAttribute('aria-label')).toBe('Continue'));
      expect(host.querySelector(line)).toBeNull();
      // The agent has stopped, and the rest of a double click does not make it go on.
      press(button, 2);
      await settled(() => expect(root.busy).toBe(false));
      expect(stop).toHaveBeenCalledTimes(2);
      expect(stop).toHaveBeenLastCalledWith({ id: 'r1', revision });
      expect(send).not.toHaveBeenCalled();
      press(button);
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    });

    it('does not stop with the second click on Send', async () => {
      report({ status: 'In review' });
      const { settled, get } = await open();
      write(get<HTMLTextAreaElement>('#prompt'), 'Then add a test');
      await settled(() => expect(get('#send').getAttribute('aria-label')).toBe('Send message'));
      press(get('#send'));
      await settled(() => expect(get('#send').getAttribute('aria-label')).toBe('Stop'));
      press(get('#send'), 2);
      await settled(() => expect(send).toHaveBeenCalledOnce());
      expect(stop).not.toHaveBeenCalled();
    });

    it('offers Stop beside files, which go along with the next message', async () => {
      const { root, host, settled, get } = await open();
      root.files = [{ id: 'f1', name: 'notes.md' }] as typeof root.files;
      await root.poll();
      await settled(() => expect(get('#send').getAttribute('aria-label')).toBe('Stop'));
      expect(get('#send').disabled).toBe(false);
      root.draft.text = 'See this file';
      await root.poll();
      await settled(() => expect(get('#send').getAttribute('aria-label')).toBe('Queue message'));
      expect(get('#send').disabled).toBe(false);
      press(get('#send'));
      await settled(() => expect(send).toHaveBeenCalledOnce());
      expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'See this file', files: ['f1'], queue: true }));
      // While it waits, the message says that it has a file.
      report({ queued: [{ id: 'q1', text: 'See these', files: ['notes.md', 'Screenshot.png'] }] });
      await root.poll();
      await settled(() => expect(host.querySelector('.gw-toolbar [title^="notes.md"]')?.textContent?.trim()).toBe('2 files'));
    });

    it('offers Stop also when the AI app cannot take a message', async () => {
      const { root, settled, get } = await open();
      apps = [app('codex', 'Codex', { ...catalog, ready: false, connected: false }), claude()];
      root.apps = apps;
      await root.poll();
      await settled(() => expect(root.app).toBeUndefined());
      await settled(() => expect(get('#send').getAttribute('aria-label')).toBe('Stop'));
      expect(get('#send').disabled).toBe(false);
      press(get('#send'));
      await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
    });
  });

  describe('without a message', () => {
    let send: ReturnType<typeof vi.fn<(input: object) => Promise<Reply>>>;
    const enter = (box: HTMLElement) =>
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));

    beforeEach(() => {
      send = vi.fn(async () => {
        const [run] = snapshot.runs;
        snapshot = { ...snapshot, runs: [{ ...run, status: 'Running', revision: 20 }] };
        return { value: snapshot.runs[0] };
      });
      window.workspace!['run.send'] = send;
    });

    it('sends a message that still waits once the agent has stopped', async () => {
      const queued = [{ id: 'q1', text: 'And the tests' }];
      snapshot.runs = [started({ status: 'Running', queued })];
      const { root, host, settled } = await open();
      const buttons = () =>
        Array.from(host.querySelectorAll('.gw-toolbar__end button'), (b) => b.textContent.trim());
      await settled(() => expect(buttons()).toContain('Remove'));
      expect(buttons()).not.toContain('Send');
      snapshot = { ...snapshot, runs: [{ ...snapshot.runs[0], status: 'Stopped', revision: 9 }] };
      await root.poll();
      await settled(() => expect(buttons()).toContain('Send'));
      const button = Array.from(host.querySelectorAll('button')).find(
        (b) => b.textContent.trim() === 'Send',
      );
      button!.click();
      await settled(() => expect(root.run?.status).toBe('Running'));
      expect(send).toHaveBeenCalledExactlyOnceWith({
        id: 'r1',
        revision: 9,
        action: 'send',
        queuedID: 'q1',
        text: '',
      });
    });

    it('tells the agent that took over to continue', async () => {
      const { root, settled, get, click, pick } = await open();
      pick('Claude Desktop');
      await settled(() => expect(root.run?.agent).toBe('claude-desktop'));
      await settled(() => expect(root.busy).toBe(false));
      expect(get('#send').getAttribute('aria-label')).toBe('Continue');
      expect(get('#send').disabled).toBe(false);
      enter(get('#prompt'));
      await settled(() => expect(root.run?.status).toBe('Running'));
      expect(send).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          id: 'r1',
          agent: 'claude-desktop',
          text: 'Continue',
          queue: false,
        }),
      );
      // The agent works now, so another Enter has nothing to say.
      await settled(() => expect(root.busy).toBe(false));
      enter(get('#prompt'));
      await settled(() => expect(root.busy).toBe(false));
      expect(send).toHaveBeenCalledOnce();
    });

    it.each(['In review', 'Merged', 'Stopped', 'Failed', 'Interrupted'])(
      'continues a run that is %s',
      async (status) => {
        snapshot.runs = [started({ status })];
        const { root, settled, get, click } = await open();
        root.draft.text = ' \n';
        await settled(() => expect(get('#send').getAttribute('aria-label')).toBe('Continue'));
        click('#send');
        await settled(() => expect(send).toHaveBeenCalledOnce());
        expect(send.mock.calls[0][0]).toMatchObject({ id: 'r1', text: 'Continue' });
      },
    );

    it('sends what the person has written', async () => {
      const { settled, get, click } = await open();
      const box = get<HTMLTextAreaElement>('#prompt');
      const write = (words: string) => {
        box.value = words;
        box.dispatchEvent(new Event('input'));
      };
      write('Now add a test');
      await settled(() => expect(get('#send').getAttribute('aria-label')).toBe('Send message'));
      write('');
      await settled(() => expect(get('#send').getAttribute('aria-label')).toBe('Continue'));
      write('Now add a test');
      click('#send');
      await settled(() => expect(send).toHaveBeenCalledOnce());
      expect(send.mock.calls[0][0]).toMatchObject({ text: 'Now add a test' });
    });

    it('answers no question', async () => {
      const answer = vi.fn(async () => ({ value: true }));
      window.workspace!['run.answer'] = answer;
      snapshot.runs = [started({ status: 'Needs you' })];
      // The second one is about an expired request, where any text goes on with the conversation.
      for (const id of ['ask-1', 'again-Q1']) {
        window.workspace!['run.items'] = async () => ({
          value: {
            run: snapshot.runs[0],
            messages,
            questions: [{ id, title: 'Which cart?', options: ['All'] }],
            plan: null,
          },
        });
        const { root, fixture, settled, get } = await open();
        await settled(() => expect(root.questions).toHaveLength(1));
        expect(get<HTMLTextAreaElement>('#prompt').placeholder).toBe('Message Codex…');
        enter(get('#prompt'));
        await root.send();
        fixture.destroy();
      }
      expect(send).not.toHaveBeenCalled();
      expect(answer).not.toHaveBeenCalled();
    });
  });

  it('explains each permission mode in the menu, while its button keeps the name alone', async () => {
    const { host, get, click, text } = await open();
    expect(text(permissions)).toBe('Manual');
    expect(get(permissions).getAttribute('aria-label')).toBe('Permissions: Manual');
    click(permissions);
    const rows = [...host.querySelectorAll('#pick-mode [role="menuitemradio"]')].map((row) => [
      row.querySelector('.gw-menu__label')?.firstChild?.textContent,
      row.querySelector('.gw-menu__hint')?.textContent,
    ]);
    expect(rows).toEqual([
      ['Manual', 'You approve every edit and each change with git or gh.'],
      ['Auto', 'Edits apply at once. You approve each change with git or gh.'],
      ['Bypass', 'Edits and shell commands run without asking.'],
      ['Assist', 'Tests, has problems fixed and merges. Asks before risky changes.'],
    ]);
  });

  it('shows the limits of the account that answers next and what the run used', async () => {
    const { limits, ...plan } = { limits: { weekly: { left: 40, checked: '' } }, connected: true };
    snapshot.accounts = [
      {
        id: 'one',
        agent: 'codex',
        name: 'Work',
        ...plan,
        limits: { weekly: { left: 90, checked: '' } },
      },
      { id: 'two', agent: 'claude-desktop', name: 'Sam', ...plan, limits },
    ];
    const usage = { contextLeft: 50, contextSize: 100 };
    snapshot.runs = [started({ account: 'one', tokens: 400, usage })];
    const refresh = vi.fn(async (_input: { id?: string }) => ({ value: false }));
    window.workspace!['usage.refresh'] = refresh;
    const { root, settled, text } = await open();
    await settled(() => expect(text('#run-usage')).toBe('50 left 7d 90% 400 tokens'));
    expect(refresh).toHaveBeenLastCalledWith({ id: 'codex' });
    const next = { agent: 'claude-desktop', model: '', effort: '' };
    snapshot.runs = [
      started({ account: 'one', tokens: 400, next, nextAccount: 'two', unmeasured: true }),
    ];
    await root.reload();
    await settled(() => expect(text('#run-usage')).toBe('Context — 7d 40%'));
    root.showUsage(snapshot.runs[0]);
    await settled(() => expect(refresh).toHaveBeenLastCalledWith({ id: 'claude-desktop' }));
    const share = { agent: 'codex', account: 'one', model: '', tokens: 400, updated: '' };
    root.showUsage({ ...snapshot.runs[0], shares: [share] });
    await settled(() => expect(refresh).toHaveBeenLastCalledWith({}));
  });

  it('passes the modes on to a new chat and leaves out what its model lost', async () => {
    const start = vi.fn(async (_input: object) => ({ error: 'DENIED' }));
    window.workspace!['run.start'] = start;
    snapshot.drafts['launch'] = {
      ...{ text: 'Explain the lexer', project: '', ticket: '', mode: 'manual', revision: 0 },
      ...{ agent: 'codex', model: 'gpt-6-luna', effort: 'low', fast: true, ultra: true },
    };
    const { root, settled, text } = await open();
    root.go('new');
    await settled(() =>
      expect(text(modelButton)).toBe('Model and effort: Luna 6 · Low · Ultra mode · Fast'),
    );
    await root.send();
    expect(start).toHaveBeenLastCalledWith(expect.objectContaining({ fast: true, ultra: true }));
    apps[0] = app('codex', 'Codex', { ...catalog, fastModels: [], ultraModels: undefined });
    await root.scan();
    await settled(() => expect(text(modelButton)).toBe('Model and effort: Luna 6 · Low'));
    await root.send();
    expect(start).toHaveBeenLastCalledWith(expect.objectContaining({ fast: false, ultra: false }));
  });

  describe('with repositories', () => {
    const checkout = (id: string) => ({
      ...{ id, name: id, base: 'main', branch: 'update/r1', direct: false, merged: false },
    });
    const [api, web, docs] = [checkout('api'), checkout('web'), checkout('docs')];
    const picker = '.studio-run-picker';

    beforeEach(() => {
      snapshot.folders = { api: 'api', web: 'web', docs: 'docs' };
      const project = { id: 'p', name: 'Payments', folders: ['api', 'docs'], sources: [] };
      const filter = { assignee: '', status: '', keyword: '', memory: '', revision: 1 };
      snapshot.projects = [{ ...project, ...filter }];
      snapshot.runs = [started({ project: 'p', checkouts: [api, web] })];
      const heads = { main: 'a' };
      const branches = { branch: 'main', head: 'a', heads, branches: ['main'], dirty: false };
      window.workspace!['repository.branches'] = async () => ({ value: branches });
      // The person has decided about every folder before.
      window.workspace!['repository.folders'] = async (input) => ({
        value: (input as { ids: string[] }).ids.map((id) => ({
          id,
          name: id,
          place: '~/' + id,
          trusted: false,
          projects: [],
        })),
      });
    });

    it('adds a draft request for the selected repository without sending or replacing my message', async () => {
      const read = vi.fn(async (_input: object) => ({
        value: { file: 'AGENTS.md', text: '', revision: 'v1', branch: 'update/r1' },
      }));
      window.workspace!['instructions.read'] = read;
      const send = vi.fn(async () => ({ value: true }));
      window.workspace!['run.send'] = send;
      const { root, settled, click, get } = await open();
      root.draft.text = 'Review the API.';
      click('#details-toggle');
      click('[aria-label="Instructions for web"]');
      await settled(() => expect(get('[aria-describedby="draft-guide-hint"]')).toBeTruthy());
      expect(read).toHaveBeenCalledExactlyOnceWith({ id: 'web', run: 'r1', scope: 'shared' });
      click('[aria-describedby="draft-guide-hint"]');
      await settled(() => expect(root.draft.text).toContain('Review the API.\nDraft shared instructions for workspace root 1'));
      expect(root.draft.text).toContain('"web"');
      expect(send).not.toHaveBeenCalled();
    });

    it('works in other repositories from the next message on', async () => {
      const change = vi.fn(async (_: object) => {
        const [run] = snapshot.runs;
        const next = { ...run, revision: run.revision + 1, checkouts: [api], removed: [web] };
        snapshot = { ...snapshot, runs: [next] };
        return { value: next };
      });
      window.workspace!['run.checkouts.set'] = change;
      const { root, host, settled, click, get, text } = await open();
      const dialog = () => host.querySelector<HTMLDialogElement>('dialog[open]');
      await settled(() => expect(text(picker)).toContain('2 repos'));
      click('#details-toggle');
      const manage = Array.from(host.querySelectorAll<HTMLElement>('#details button')).find((b) =>
        b.textContent!.includes('Manage repos'),
      )!;
      manage.click();
      await settled(() => expect(dialog()?.querySelector('[data-remove-repo]')).toBeTruthy());
      const offered = [...dialog()!.querySelectorAll('[data-add-repo]')];
      expect(offered.map((b) => b.textContent!.trim())).toEqual(['docs']);
      click('[data-remove-repo="web"]');
      // A snapshot that was asked for before the change must not bring the old folders back.
      const before = structuredClone(snapshot);
      let late = (_: { value: unknown }) => {};
      const read = window.workspace!['workspace.snapshot'];
      window.workspace!['workspace.snapshot'] = () => new Promise((resolve) => (late = resolve));
      const poll = root.poll();
      window.workspace!['workspace.snapshot'] = read;
      click('dialog[open] .gw-btn--primary');
      await settled(() => expect(text(picker)).toContain('1 repo'));
      late({ value: before });
      await poll;
      await settled(() => expect(text(picker)).toContain('1 repo'));
      expect(change).toHaveBeenCalledExactlyOnceWith({
        id: 'r1',
        revision: 7,
        checkouts: [{ id: 'api', base: 'main', head: '', direct: false }],
      });
      expect(dialog()).toBeNull();
      expect(get('#details').textContent).not.toContain('web');

      // A refusal can come after the person has gone. It means that something here is out of date.
      let refuse = (_: { error: string }) => {};
      window.workspace!['run.checkouts.set'] = () => new Promise((resolve) => (refuse = resolve));
      click(picker);
      await settled(() => expect(dialog()?.querySelector('[data-add-repo="docs"]')).toBeTruthy());
      click('[data-add-repo="docs"]');
      await settled(() =>
        expect(dialog()?.querySelector('[data-remove-repo="docs"]')).toBeTruthy(),
      );
      click('dialog[open] .gw-btn--primary');
      root.go('chats');
      await settled(() => expect(host.querySelector(picker)).toBeNull());
      snapshot = { ...snapshot, runs: [{ ...snapshot.runs[0], revision: 9 }] };
      refuse({ error: 'BUSY' });
      await settled(() =>
        expect(host.textContent).toContain('Explain the parser: Could not add docs.'),
      );
      await settled(() => expect(root.state!.runs[0].revision).toBe(9));
    });

    it('goes on with a change while the person is elsewhere, and tells how it ended', async () => {
      const answers: ((reply: Reply) => void)[] = [];
      const change = vi.fn((_: object) => new Promise<Reply>((resolve) => answers.push(resolve)));
      window.workspace!['run.checkouts.set'] = change;
      const { root, host, settled, click, get, text } = await open();
      const dialog = () => host.querySelector<HTMLDialogElement>('dialog[open]');
      const names = () =>
        [...dialog()!.querySelectorAll('.studio-repo-name .gw-text-h3')].map((n) => n.textContent);
      const all = ['api', 'web', 'docs'];
      const apply = 'dialog[open] .gw-dialog__footer .gw-btn--primary';
      /** Adds a folder, leaves the run and is back in the window before the answer. */
      const leave = async () => {
        await settled(() => expect(text(picker)).toContain('2 repos'));
        click(picker);
        await settled(() => expect(dialog()?.querySelector('[data-add-repo="docs"]')).toBeTruthy());
        click('[data-add-repo="docs"]');
        await settled(() => expect(names()).toEqual(all));
        click(apply);
        root.go('chats');
        await settled(() => expect(host.querySelector(picker)).toBeNull());
        root.go('chat/r1');
        await settled(() => expect(get(picker)).toBeTruthy());
        click(picker);
        await settled(() => expect(names()).toEqual(all));
        expect(get(apply).getAttribute('aria-busy')).toBe('true');
        click(apply);
      };

      await leave();
      answers[0]({ error: 'BUSY' });
      await settled(() => expect(dialog()).toBeNull());
      expect(host.textContent).toContain('Explain the parser: Could not add docs.');
      expect(text(picker)).toContain('2 repos');

      await leave();
      const next = { ...snapshot.runs[0], revision: 8, checkouts: [api, web, docs] };
      snapshot = { ...snapshot, runs: [next] };
      answers[1]({ value: next });
      await settled(() => expect(dialog()).toBeNull());
      expect(text(picker)).toContain('3 repos');
      expect(change).toHaveBeenCalledTimes(2);
    });
  });

  describe('with subagents', () => {
    const helper = (id: string, state: Subagent['state'] = 'working'): Subagent => ({
      id,
      title: 'Find the callers',
      state,
      started: '2026-01-01T00:00:00Z',
    });
    const wide = (matches: boolean) =>
      vi.stubGlobal('matchMedia', () => ({
        matches,
        addEventListener() {},
        removeEventListener() {},
      }));

    it('shows them beside the conversation until the person closes that place', async () => {
      wide(true);
      snapshot.runs = [started({ status: 'Running' })];
      const { root, host, settled, click, text } = await open();
      expect(host.querySelector('#details')).toBeNull();
      const focused = document.activeElement;
      subagents = [helper('a'), helper('b'), helper('c', 'finished')];
      snapshot = { ...snapshot, runs: [{ ...snapshot.runs[0], revision: 8 }] };
      await root.poll();
      await settled(() => expect(host.querySelector('#details #studio-subagents')).toBeTruthy());
      expect(document.activeElement).toBe(focused);
      expect(host.querySelector('#subagents-working')).toBeNull();
      click('#details [aria-label="Close details"]');
      expect(text('#subagents-working')).toBe('2 subagents working');
      snapshot = { ...snapshot, runs: [{ ...snapshot.runs[0], revision: 9 }] };
      await root.poll();
      await settled(() => expect(root.thread?.run.revision).toBe(9));
      expect(host.querySelector('#details')).toBeNull();
      click('#subagents-working');
      expect(host.querySelector('#details #studio-subagents')).toBeTruthy();
      expect(host.querySelector('#subagents-working')).toBeNull();
    });

    it('names those at work in the conversation of a narrow window', async () => {
      wide(false);
      subagents = [helper('a')];
      snapshot.runs = [started({ status: 'Running' })];
      const { root, host, settled, text } = await open();
      await settled(() => expect(text('#subagents-working')).toBe('1 subagent working'));
      expect(host.querySelector('#details')).toBeNull();
      // Nothing is at work once the run has ended.
      snapshot = { ...snapshot, runs: [{ ...snapshot.runs[0], status: 'Stopped', revision: 9 }] };
      await root.poll();
      await settled(() => expect(host.querySelector('#subagents-working')).toBeNull());
    });
  });
});
