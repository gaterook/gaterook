import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { DevelopmentStore } from '../../core/stores/development.store';
import { TeamsStore } from '../../core/stores/teams.store';
import { provideKitIcons } from '../../kit/icons';
import { GwOverviewJobs } from './overview-jobs';
import { OverviewData } from './overview.data';

interface World {
  readonly trackers?: readonly unknown[] | null;
  readonly attention?: number;
  readonly runs?: readonly { readonly state: string }[];
  readonly health?: readonly { readonly state: string }[] | null;
  readonly clients?: readonly { readonly status: string }[] | null;
  readonly teams?: 'unknown' | 'signed-out' | 'signed-in';
  readonly waiting?: number;
}

function mount(world: World) {
  const development = {
    connections: signal(world.trackers ?? null),
    attention: signal(world.attention ?? 0),
    runs: signal(world.runs ?? []),
    load: vi.fn(),
    loadRuns: vi.fn(),
  };
  const data = {
    overview: signal(world.health ? { health: world.health } : null),
    clients: signal(world.clients ? { clients: world.clients } : null),
  };
  const teams = {
    status: signal(world.teams && world.teams !== 'unknown' ? {} : null),
    signedIn: signal(world.teams === 'signed-in'),
    waiting: signal(world.waiting ?? 0),
  };
  TestBed.configureTestingModule({
    providers: [
      provideKitIcons(),
      provideRouter([]),
      { provide: DevelopmentStore, useValue: development },
      { provide: OverviewData, useValue: data },
      { provide: TeamsStore, useValue: teams },
    ],
  });
  const fixture = TestBed.createComponent(GwOverviewJobs);
  fixture.detectChanges();
  const host = fixture.nativeElement as HTMLElement;
  const cards = () =>
    Array.from(host.querySelectorAll('li')).map((li) => ({
      title: li.querySelector('h2 a')?.textContent?.trim(),
      to: li.querySelector('h2 a')?.getAttribute('href'),
      end: li.querySelector('.gw-status-tile__end')?.textContent?.trim() ?? null,
      step: li.querySelector('.gw-status-tile__end a.gw-btn')?.getAttribute('href') ?? null,
    }));
  return { host, cards, development };
}

describe('Overview job cards', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('names the four jobs in the sidebar’s order, each opening its section, and loads what Tasks needs', () => {
    const { host, cards, development } = mount({});
    expect(host.querySelector('ul')!.getAttribute('aria-label')).toBe('What you can do with GateRook');
    expect(cards().map((c) => [c.title, c.to, c.end])).toEqual([
      ['Tasks', '/tasks', null],
      ['Connections', '/connections', null],
      ['AI apps', '/clients', null],
      ['Sharing', '/teams', null],
    ]);
    expect(development.load).toHaveBeenCalled();
    expect(development.loadRuns).toHaveBeenCalled();
  });

  it('offers each job’s first step while it isn’t set up', () => {
    const { cards } = mount({ trackers: [], health: [], clients: [{ status: 'detected' }], teams: 'signed-out' });
    expect(cards().map((c) => [c.end, c.step])).toEqual([
      ['Connect a ticket system', '/tasks/trackers'],
      ['Add connection', '/connections/new'],
      ['Connect an AI app', '/clients'],
      ['Set up sharing', '/teams'],
    ]);
  });

  it('says each job’s state once it is in use, what waits for you first', () => {
    const health = [{ state: 'unreachable' }, ...Array.from({ length: 11 }, () => ({ state: 'healthy' }))];
    const { cards } = mount({
      trackers: [{}], attention: 4, health, teams: 'signed-in', waiting: 4,
      clients: [{ status: 'connected' }, { status: 'connected' }, { status: 'detected' }],
    });
    expect(cards().map((c) => c.end)).toEqual([
      '4 runs wait for you',
      '1 of 12 unreachable',
      '2 connected',
      '4 requests wait for you',
    ]);
  });

  it('counts the agents at work, and says when nothing waits', () => {
    const { cards } = mount({
      trackers: [{}], runs: [{ state: 'working' }, { state: 'idle' }, { state: 'stopped' }],
      health: [{ state: 'healthy' }, { state: 'healthy' }], clients: [{ status: 'connected' }], teams: 'signed-in',
    });
    expect(cards().map((c) => c.end)).toEqual(['2 agents at work', '2 healthy', '1 connected', 'Nothing waits for you']);
  });
});
