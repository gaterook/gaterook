import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ApiError } from '../../core/api/api-error';
import { DevelopmentApi, Run } from '../../core/api/development.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { CoreStore } from '../../core/stores/core.store';
import { TimeService } from '../../core/time/time.service';
import { AriaDisabledGuard } from '../../kit/aria-disabled';
import { provideKitIcons } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { GwRunSubagents } from './run-subagents';
import { Subagent } from './task.data';
import { run } from './task.fixtures';

@Component({
  imports: [GwRunSubagents],
  template: `<section gwRunSubagents [compact]="compact()" [run]="run()" agent="Claude Code" [subagents]="agents()"></section>`,
})
class Host {
  readonly compact = signal(false);
  readonly run = signal<Run>(run({ state: 'working', stopsSubagents: true }));
  readonly agents = signal<readonly Subagent[]>([
    {
      id: 'toolu_1',
      title: 'Find the tests',
      status: 'in_progress',
      at: '2026-10-22T12:00:00Z',
      steps: [{ text: 'Running', code: 'rg retry' }],
      output: '',
    },
    { id: 'toolu_2', title: 'Read the docs', status: 'completed', at: '2026-10-22T12:01:00Z', steps: [], output: 'The docs say 3 retries.' },
    { id: 'toolu_3', title: 'Check the API', status: 'stopped', at: '2026-10-22T12:02:00Z', steps: [], output: '' },
  ]);
}

let api: Record<string, ReturnType<typeof vi.fn>>;

beforeEach(() => {
  api = { stopSubagent: vi.fn().mockResolvedValue(run()) };
  TestBed.configureTestingModule({
    providers: [
      provideKitIcons(),
      { provide: DevelopmentApi, useValue: api },
      { provide: DesktopBridge, useValue: {} },
      { provide: CoreStore, useValue: { address: () => '127.0.0.1:7475' } },
      // Four minutes after the first subagent started.
      { provide: TimeService, useValue: { now: () => Date.parse('2026-10-22T12:04:00Z') } },
    ],
  });
  TestBed.inject(AriaDisabledGuard).install();
});
afterEach(() => (document.body.innerHTML = ''));

async function render(setup: (h: Host) => void = () => undefined) {
  const fixture: ComponentFixture<Host> = TestBed.createComponent(Host);
  setup(fixture.componentInstance);
  document.body.appendChild(fixture.nativeElement);
  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      await fixture.whenStable();
      await new Promise((r) => setTimeout(r));
    }
  };
  await settle();
  const el = fixture.nativeElement as HTMLElement;
  const button = (name: string) =>
    [...el.querySelectorAll('button')].find((b) =>
      (b.getAttribute('aria-label') ?? b.textContent ?? '').trim().startsWith(name),
    ) as HTMLButtonElement | undefined;
  const click = async (b: Element | undefined) => {
    (b as HTMLElement).click();
    await settle();
  };
  return { el, button, click, host: fixture.componentInstance, settle };
}

const squash = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();

describe('GwRunSubagents', () => {
  it('places finished subagents behind a single header disclosure in the workspace inspector', async () => {
    const { el, click, button } = await render(h => {
      h.compact.set(true);
      h.agents.update(agents => agents.filter(agent => agent.status === 'completed'));
    });
    const toggle = button('1 finished')!;
    const body = el.querySelector<HTMLElement>('.gw-card__body')!;
    expect(el.querySelector('header')?.contains(toggle)).toBe(true);
    expect(body.hidden).toBe(true);
    await click(toggle);
    expect(body.hidden).toBe(false);
    expect(body.textContent).toContain('Read the docs');
  });

  it('shows the working subagent with its time and Stop, and keeps the finished ones under "2 finished"', async () => {
    const { el, button, click } = await render();
    expect(squash(el.querySelector('.gw-card__description')?.textContent)).toBe(
      '1 working · as reported by Claude Code',
    );
    const working = el.querySelector('[aria-label="Working subagents"]')!;
    expect(squash(working.textContent)).toContain('Find the tests');
    const time = working.querySelector('.agents__time') as HTMLElement;
    expect(time.textContent?.trim()).toBe('4 min');
    expect(getComputedStyle(time).whiteSpace).toBe('nowrap');
    expect(getComputedStyle(time).flexShrink).toBe('0');
    expect(squash(working.textContent)).toContain('Running rg retry');
    expect(squash(working.textContent)).not.toContain('Read the docs');

    const more = button('2 finished')!;
    expect(more.getAttribute('aria-expanded')).toBe('false');
    expect((el.querySelector('#tk-agents-done') as HTMLElement).hidden).toBe(true);
    await click(more);
    expect(more.getAttribute('aria-expanded')).toBe('true');
    const done = el.querySelector('#tk-agents-done')!;
    expect(squash(done.textContent)).toContain('Read the docs, finished');
    expect(squash(done.textContent)).toContain('Check the API, stopped');
    // Finished ones can't be stopped.
    expect(button('Stop the subagent: Read the docs')).toBeUndefined();

    await click(button('Stop the subagent: Find the tests'));
    expect(api['stopSubagent']).toHaveBeenCalledWith('run_1', 'toolu_1');
  });

  it('opens a subagent to its own steps and its answer', async () => {
    const { el, button, click } = await render();
    const open = el.querySelector<HTMLButtonElement>('[aria-controls="tk-agent-toolu_1"]')!;
    expect(open.getAttribute('aria-expanded')).toBe('false');
    await click(open);
    expect(open.getAttribute('aria-expanded')).toBe('true');
    expect(squash(el.querySelector('#tk-agent-toolu_1')?.textContent)).toBe('Running rg retry');

    await click(button('2 finished'));
    await click(el.querySelector('[aria-controls="tk-agent-toolu_2"]')!);
    const answer = el.querySelector('#tk-agent-toolu_2')!;
    expect(squash(answer.textContent)).toContain('Claude Code didn’t report this subagent’s own steps.');
    expect(squash(answer.textContent)).toContain('The docs say 3 retries.');
  });

  it('shows no Stop where the agent can’t stop one subagent, or the run isn’t active', async () => {
    const { el, button, host, settle } = await render((h) =>
      h.run.set(run({ state: 'working', stopsSubagents: false })),
    );
    expect(button('Stop the subagent')).toBeUndefined();
    host.run.set(run({ state: 'stopped', stopsSubagents: true }));
    await settle();
    expect(button('Stop the subagent')).toBeUndefined();
    const last = el.querySelector('[aria-label="Subagents last reported working"]')!;
    expect(squash(last.textContent)).toContain('Last reported working');
    expect(last.querySelector('.gw-spinner')).toBeNull();
    expect(last.textContent).not.toContain('4 min');
  });

  it('tells why a subagent wasn’t stopped', async () => {
    api['stopSubagent'].mockRejectedValue(
      new ApiError('conflict', 409, { title: 'Can’t stop the subagent', detail: 'It has ended.' }),
    );
    const show = vi.spyOn(TestBed.inject(ToastService), 'show');
    const { button, click } = await render();
    await click(button('Stop the subagent: Find the tests'));
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ tone: 'danger', body: 'It has ended.' }));
  });
});
