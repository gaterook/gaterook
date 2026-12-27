import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Toasts } from '../kit/toast';
import { workspaceIcons } from './icons';
import type { Agent, Attachment, Draft, Message, Run, Snapshot, Thread } from './model';
import { InOrder, Outbox } from './outbox';
import { Workspace } from './workspace';

type Reply = { value: unknown } | { error: string };

const run = (over: Partial<Run> = {}): Run => ({
  id: 'r1',
  title: 'Explain the parser',
  ticket: '',
  linked: '',
  project: '',
  agent: 'codex',
  model: '',
  effort: '',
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
const thread = (over: Partial<Run> = {}): Thread => ({
  run: run(over),
  messages: [],
  questions: null,
});

describe('Words on their way', () => {
  it('put their agent to work until the page knows them', () => {
    const outbox = TestBed.inject(Outbox);
    const runs = [run(), run({ id: 'r2' })];
    expect(outbox.applied(runs)).toBe(runs);
    const words = outbox.add('r1', 'Go on');
    outbox.add('r2', 'Later', { queued: true });
    expect(outbox.applied(runs).map(({ status }) => status)).toEqual(['Running', 'In review']);
    expect(outbox.shown(thread()).messages).toMatchObject([{ role: 'You', text: 'Go on' }]);
    // The core has them, and the page reads the run and the conversation one after the other.
    outbox.taken(words, { revision: 8 });
    const newer = [run({ revision: 8, status: 'Running' }), runs[1]];
    outbox.settle(newer, thread());
    expect(outbox.shown(thread()).messages).toHaveLength(1);
    outbox.settle(newer, thread({ revision: 8 }));
    expect(outbox.of('r1')).toEqual([]);
    expect(outbox.of('r2')).toHaveLength(1);
  });

  it('come back together, in the order in which they were sent', () => {
    const outbox = TestBed.inject(Outbox);
    outbox.taken(outbox.add('r1', 'Taken'), { revision: 8 });
    outbox.add('r1', 'First');
    outbox.add('r2', 'Of another conversation');
    outbox.add('r1', 'Second', { queued: true });
    expect(outbox.recall('r1').map(({ text }) => text)).toEqual(['First', 'Second']);
    expect(outbox.all().map(({ text }) => text)).toEqual(['Taken', 'Of another conversation']);
  });

  it('leave the page again when nobody takes them', async () => {
    const outbox = TestBed.inject(Outbox);
    const refused = outbox.during('r1', 'Merge these changes into main.', () =>
      Promise.reject(new Error('No')),
    );
    expect(outbox.of('r1')).toHaveLength(1);
    await expect(refused).rejects.toThrow('No');
    expect(outbox.of('r1')).toEqual([]);
  });

  it('go one after the other in one conversation, and side by side in two', async () => {
    const order = new InOrder();
    const steps: string[] = [];
    let end!: () => void;
    const first = order.run('r1', () =>
      new Promise<void>((resolve) => (end = resolve)).then(() => steps.push('first')),
    );
    const second = order.run('r1', async () => steps.push('second'));
    await order.run('r2', async () => steps.push('other'));
    expect(steps).toEqual(['other']);
    end();
    await Promise.all([first, second]);
    expect(steps).toEqual(['other', 'first', 'second']);
    // A failure holds nothing up.
    await expect(order.run('r1', () => Promise.reject(new Error('No')))).rejects.toThrow('No');
    await expect(order.run('r1', async () => 'on')).resolves.toBe('on');
  });
});

/** The window with a core that keeps drafts, revisions and messages by its real rules, and answers when the test wants. */
describe('A message that is sent', () => {
  const previous = location.href;
  let snapshot: Snapshot;
  let messages: Record<string, Message[]>;
  let calls: [method: string, input: Record<string, unknown>][];
  /** Holds the next answer of a command back, or turns it into a refusal. */
  let holds: { method: string; until: Promise<string> }[];

  const find = (id: unknown) => snapshot.runs.find((r) => r.id === id)!;
  const put = (id: string, over: Partial<Run>) => {
    const runs = snapshot.runs.map((r) =>
      r.id === id ? { ...r, revision: r.revision + 1, ...over } : r,
    );
    snapshot = { ...snapshot, runs };
    return { value: find(id) };
  };
  const later = (method: string) => {
    let answer!: (refusal?: string) => void;
    holds.push({
      method,
      until: new Promise((resolve) => (answer = (refusal = '') => resolve(refusal))),
    });
    return answer;
  };
  type Input = Record<string, unknown> & { id: string; text: string; revision: number };
  const core: Record<string, (input: Input) => Reply> = {
    'draft.save': (input) => {
      const { id } = input;
      const draft = input['draft'] as Draft;
      if (draft.revision !== (snapshot.drafts[id]?.revision ?? 0)) return { error: 'STALE' };
      snapshot = {
        ...snapshot,
        drafts: { ...snapshot.drafts, [id]: { ...draft, revision: draft.revision + 1 } },
      };
      return { value: draft.revision + 1 };
    },
    'run.send': (input) => {
      const { id, text, revision } = input;
      const draft = snapshot.drafts[id];
      if (draft && !input['draftID']) return { error: 'STALE' };
      if ((draft?.revision ?? 0) !== (input['draftRevision'] ?? 0)) return { error: 'STALE' };
      const now = find(id);
      if (now.status === 'Running') {
        if (!input['queue']) return { error: 'BUSY' };
      } else if (now.revision !== revision) return { error: 'STALE' };
      const { [id]: _sent, ...drafts } = snapshot.drafts;
      snapshot = { ...snapshot, drafts };
      if (now.status === 'Running')
        return put(id, { queued: [...(now.queued ?? []), { id: text, text }] });
      messages[id].push({ role: 'You', text });
      return put(id, { status: 'Running' });
    },
    'run.start': (input) => {
      const { text } = input;
      const { launch: _sent, ...drafts } = snapshot.drafts;
      messages['r9'] = [{ role: 'You', text }];
      const started = run({
        id: 'r9',
        title: text,
        status: 'Running',
        revision: 1,
        agent: String(input['agent']),
      });
      snapshot = { ...snapshot, drafts, runs: [...snapshot.runs, started] };
      return { value: started };
    },
    'run.configure': ({ id, revision, ...settings }) =>
      find(id).revision === revision ? put(id, settings as Partial<Run>) : { error: 'STALE' },
    'run.stop': ({ id }) => put(id, { status: 'Stopped' }),
  };

  beforeEach(() => {
    calls = [];
    holds = [];
    messages = {
      r1: [
        { role: 'You', text: 'Explain the parser' },
        { role: 'codex', text: 'It reads tokens.' },
      ],
      r2: [],
    };
    const codex: Agent = {
      ...{
        id: 'codex',
        name: 'Codex',
        installed: true,
        ready: true,
        canSignIn: false,
        connected: true,
      },
      ...{
        models: ['gpt-6-sol'],
        defaultModel: 'gpt-6-sol',
        modelsCheckedAt: Date.now(),
        account: 'work@example.com',
      },
    };
    const nothing = { present: false, code: 'NONE', schema: 0, services: 0, disabled: 0 };
    snapshot = {
      ...{
        started: true,
        connected: { codex: true },
        folders: {},
        projects: [],
        assignments: {},
        drafts: {},
      },
      runs: [run(), run({ id: 'r2', title: 'Another chat' })],
      migration: { ...nothing, trackers: 0, accounts: 0, runs: 0 },
    };
    const ok = (value: unknown) => async () => ({ value });
    const commands = Object.entries(core).map(([method, act]) => [
      method,
      async (input: object) => {
        calls.push([method, input as Input]);
        const hold = holds.find((h) => h.method === method);
        if (hold) {
          const refusal = await hold.until;
          holds.splice(holds.indexOf(hold), 1);
          if (refusal) return { error: refusal };
        }
        return act(input as Input);
      },
    ]);
    window.workspace = {
      'workspace.snapshot': async () => ({ value: structuredClone(snapshot) }),
      'agent.list': async (input) => ({
        value: !('id' in input) || input.id === 'codex' ? [codex] : [],
      }),
      'run.items': async (input) => {
        const { id } = input as { id: string };
        return {
          value: structuredClone({
            run: find(id),
            messages: messages[id],
            questions: null,
            plan: null,
          }),
        };
      },
      'preferences.get': ok(null),
      'services.status': ok({ state: 'offline', count: 0, message: 'Offline' }),
      'integration.status': ok([]),
      'issue.list': ok({ issues: [], partial: false }),
      ...Object.fromEntries(commands),
    };
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
  });
  afterEach(() => {
    delete window.workspace;
    history.replaceState(null, '', previous);
  });

  async function open(hash = '#chat/r1') {
    history.replaceState(null, '', hash);
    const fixture = TestBed.createComponent(Workspace);
    const root = fixture.componentInstance;
    const host = fixture.nativeElement as HTMLElement;
    const settled = (done: () => void) =>
      vi.waitFor(() => {
        fixture.detectChanges();
        done();
      });
    await settled(() => expect(root.app?.id).toBe('codex'));
    const box = () => host.querySelector<HTMLTextAreaElement>('#prompt')!;
    const write = (words: string) => {
      box().value = words;
      box().dispatchEvent(new Event('input'));
    };
    const enter = () =>
      box().dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    const said = () =>
      Array.from(host.querySelectorAll('#thread .studio-user'), (li) => li.textContent!.trim());
    const text = (selector: string) =>
      host.querySelector(selector)?.textContent?.replace(/\s+/g, ' ').trim();
    const go = async (path: string) => {
      root.go(path);
      await vi.waitFor(() => expect(root.path).toBe(path));
      fixture.detectChanges();
    };
    if (hash === '#chat/r1') await settled(() => expect(said()).toEqual(['Explain the parser']));
    return { ...{ fixture, root, host, settled, box, write, enter, said, text, go } };
  }
  const sent = (method = 'run.send') =>
    calls.flatMap(([name, input]) => (name === method ? [input] : []));

  it('stands in the conversation at once, and is there once', async () => {
    const answer = later('run.send');
    const { settled, box, write, enter, said, text, host } = await open();
    write('Go on');
    enter();
    await settled(() => expect(said()).toEqual(['Explain the parser', 'Go on']));
    await settled(() => expect(box().value).toBe(''));
    expect([text('#agent-working'), box().readOnly]).toEqual(['Codex is working', false]);
    expect(host.querySelector('#next-step .gw-card')).toBeNull();
    // A second press says nothing new.
    enter();
    answer();
    await settled(() => expect(snapshot.runs[0].status).toBe('Running'));
    await settled(() => expect(said()).toEqual(['Explain the parser', 'Go on']));
    expect(sent()).toHaveLength(1);
  });

  it('is followed by the next one, which waits for its end', async () => {
    const answer = later('run.send');
    const { settled, write, enter, box, said, text } = await open();
    write('First');
    enter();
    await settled(() => expect(box().value).toBe(''));
    write('Second');
    enter();
    await settled(() => expect(text('.studio-reply')).toContain('Queued 1Second'));
    expect(sent()).toHaveLength(1);
    answer();
    await settled(() => expect(sent()).toHaveLength(2));
    await settled(() =>
      expect(snapshot.runs[0].queued).toEqual([{ id: 'Second', text: 'Second' }]),
    );
    expect(sent().map(({ text, queue }) => [text, queue])).toEqual([
      ['First', false],
      ['Second', true],
    ]);
    await settled(() => expect(said().at(-1)).toBe('First'));
    expect([box().value, snapshot.drafts]).toEqual(['', {}]);
  });

  it('comes back in front of everything that was written after it', async () => {
    const answer = later('run.send');
    const { root, settled, write, enter, box, said, text } = await open();
    const file: Attachment = { id: 'f1', name: 'trace.txt', size: 5 };
    root.attach([file]);
    write('First');
    enter();
    await settled(() => expect(box().value).toBe(''));
    expect(root.files).toEqual([]);
    write('Second');
    enter();
    await settled(() => expect(box().value).toBe(''));
    write('Third');
    answer('DENIED');
    await settled(() => expect(box().value).toBe('First\nSecond\nThird'));
    expect([said(), root.files]).toEqual([['Explain the parser'], [file]]);
    expect(text('#composer [role="alert"]')).toContain('Access denied');
    expect(sent()).toHaveLength(1);
    // The core has all of it as a draft, and the next press sends it.
    await settled(() => expect(snapshot.drafts['r1'].text).toBe('First\nSecond\nThird'));
    enter();
    await settled(() =>
      expect(sent().at(-1)).toMatchObject({ text: 'First\nSecond\nThird', files: ['f1'] }),
    );
    await settled(() => expect(messages['r1'].at(-1)?.text).toBe('First\nSecond\nThird'));
  });

  it('belongs to its conversation, wherever the person is by then', async () => {
    const answer = later('run.send');
    const { settled, write, enter, box, said, go } = await open();
    write('For the first chat');
    enter();
    await go('chat/r2');
    write('For the second chat');
    answer('DENIED');
    const toasts = () => TestBed.inject(Toasts).all();
    await settled(() =>
      expect(toasts()).toMatchObject([{ title: 'Not sent', link: { href: '#chat/r1' } }]),
    );
    expect([box().value, said()]).toEqual(['For the second chat', []]);
    // It can still go out from there, and the other one waits in its own box.
    enter();
    await settled(() =>
      expect(messages['r2']).toEqual([{ role: 'You', text: 'For the second chat' }]),
    );
    await go('chat/r1');
    await settled(() => expect(box().value).toBe('For the first chat'));
  });

  it('waits for the settings that were chosen before it', async () => {
    const answer = later('run.configure');
    const { root, settled, write, enter, said } = await open();
    root.chooseMode('auto');
    write('Go on');
    enter();
    await settled(() => expect(said().at(-1)).toBe('Go on'));
    expect(sent()).toEqual([]);
    answer();
    await settled(() =>
      expect(snapshot.runs[0]).toMatchObject({ mode: 'auto', status: 'Running' }),
    );
    expect(sent()).toMatchObject([{ revision: 8 }]);
  });

  it('can be stopped before anybody has taken it', async () => {
    const answer = later('run.send');
    const { settled, write, enter, host, text } = await open();
    write('Go on');
    enter();
    await settled(() =>
      expect(host.querySelector('#send')?.getAttribute('aria-label')).toBe('Stop'),
    );
    host.querySelector<HTMLButtonElement>('#send')!.click();
    expect(sent('run.stop')).toEqual([]);
    answer();
    await settled(() => expect(sent('run.stop')).toEqual([{ id: 'r1', revision: 8 }]));
    await settled(() => expect(text('#run-ended')).toContain('Codex stopped'));
  });

  it('is stored while the person writes, once they pause or leave', async () => {
    const { settled, write } = await open();
    for (const words of ['G', 'Go', 'Go o', 'Go on']) write(words);
    expect(sent('draft.save')).toEqual([]);
    await settled(() => expect(snapshot.drafts['r1'].text).toBe('Go on'));
    expect(sent('draft.save')).toHaveLength(1);
    write('Go on now');
    window.dispatchEvent(new Event('blur'));
    await settled(() => expect(sent('draft.save')).toHaveLength(2));
    expect(snapshot.drafts['r1'].text).toBe('Go on now');
  });

  describe('and starts a chat', () => {
    it('shows it before the core has it, with what is written meanwhile', async () => {
      const answer = later('run.start');
      const { root, settled, write, enter, box, said, text } = await open('#new');
      write('Compare the parsers');
      enter();
      await settled(() => expect(said()).toEqual(['Compare the parsers']));
      expect([text('h1'), text('#agent-working')]).toEqual([
        'Compare the parsers',
        'Starting Codex…',
      ]);
      await settled(() => expect(box().value).toBe(''));
      write('Which one is faster?');
      enter();
      await settled(() => expect(text('.studio-reply')).toContain('Queued 1Which one is faster?'));
      await settled(() => expect(box().value).toBe(''));
      write('And the memory');
      const field = box();
      answer();
      await settled(() => expect(root.path).toBe('chat/r9'));
      // The same box goes on, with the words and the caret in it.
      expect([box() === field, box().value]).toEqual([true, 'And the memory']);
      await settled(() =>
        expect(snapshot.runs.at(-1)?.queued).toMatchObject([{ text: 'Which one is faster?' }]),
      );
      await settled(() => expect(said()).toEqual(['Compare the parsers']));
      expect(sent('run.start')).toHaveLength(1);
      await settled(() => expect(snapshot.drafts['r9'].text).toBe('And the memory'));
      await settled(() => expect(root.draft.text).toBe('And the memory'));
    });

    it('is back on its page when the chat does not start', async () => {
      const answer = later('run.start');
      const { root, settled, write, enter, box, host, text } = await open('#new');
      write('Compare the parsers');
      enter();
      await settled(() => expect(text('#agent-working')).toBe('Starting Codex…'));
      await settled(() => expect(box().value).toBe(''));
      answer('BUSY');
      await settled(() => expect(host.querySelector('#agent-working')).toBeNull());
      await settled(() => expect(box().value).toBe('Compare the parsers'));
      expect([root.path, text('h1')]).toEqual(['new', 'Start a quick chat']);
      expect(text('#composer [role="alert"]')).toContain('busy');
      enter();
      await settled(() => expect(root.path).toBe('chat/r9'));
    });

    it('stops it as soon as it is there', async () => {
      const answer = later('run.start');
      const { settled, write, enter, host, text } = await open('#new');
      write('Compare the parsers');
      enter();
      await settled(() =>
        expect(host.querySelector('#send')?.getAttribute('aria-label')).toBe('Stop'),
      );
      host.querySelector<HTMLButtonElement>('#send')!.click();
      await settled(() => expect(text('#agent-working')).toBe('Stopping…'));
      answer();
      await settled(() => expect(sent('run.stop')).toEqual([{ id: 'r9', revision: 1 }]));
      await settled(() => expect(text('#run-ended')).toContain('Codex stopped'));
    });
  });
});
