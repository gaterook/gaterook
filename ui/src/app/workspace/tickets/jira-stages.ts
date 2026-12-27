import { computed, signal } from '@angular/core';
import { request } from '../client';
import type { Binding, Issue } from './tickets-store';

/** Release queues belong in review, but are not destinations for a first review. */
type Role = 'work' | 'review' | 'release';
type Manual = 'work' | 'review' | '';
interface Choice {
  readonly auto?: Role;
  readonly manual?: Manual;
}
type Choices = Record<string, Choice>;
export type Workflow = ReadonlyMap<string, Role>;

const key = (name: string) => name.trim().replace(/\s+/g, ' ').toLowerCase();
const standard = (name: string): Role | undefined => {
  if (/^(in progress|in development|implementing|development)$/.test(name)) return 'work';
  if (/^(ready (for|to) (release|deploy|deployment|production)|awaiting (release|deployment))$/.test(name))
    return 'release';
  if (
    /^((in|code|peer|ready for|awaiting) )?(review|qa|testing|test|verification|quality assurance)$/.test(
      name,
    )
  )
    return 'review';
  return undefined;
};

/** Until a connected app answers, keep familiar review and testing terms useful offline. */
function fallback(name: string): Role {
  return standard(name) ?? (/review|\bqa\b|\btest|\bverif/i.test(name) ? 'review' : 'work');
}

export function roleOf(name: string, workflow?: Workflow): Role {
  const status = key(name);
  return workflow?.get(status) ?? fallback(status);
}

/** One Jira account and project. Neither a late AI answer nor a refreshed list can replace a manual choice. */
class ProjectStages {
  private readonly choices = signal(new Map<string, Choice>());
  private readonly labels = signal(new Map<string, string>());
  readonly saving = signal(false);
  readonly error = signal('');
  readonly mapping = signal(false);
  readonly workflow = computed<Workflow>(() => {
    const roles = new Map<string, Role>();
    for (const [name, { auto, manual }] of this.choices()) {
      const role = auto ?? fallback(name);
      roles.set(name, manual === 'review' && role === 'release' ? role : manual || role);
    }
    return roles;
  });
  readonly rows = computed(() => {
    const choices = this.choices();
    return [...this.labels()]
      .map(([name, label]) => {
        const { manual = '', auto } = choices.get(name) ?? {};
        return {
          name,
          label,
          manual,
          automatic: (auto ?? fallback(name)) === 'work' ? 'In progress' : 'In review',
        };
      })
      .sort((a, b) => a.label.localeCompare(b.label));
  });

  private readonly place;
  private ready?: Promise<void>;
  private queued = false;
  private retryAfter = 0;
  active = true;

  constructor(
    readonly account: string,
    readonly scope: string,
  ) {
    this.place = { id: account, scope };
  }

  /** Only projects with active work need a read. A later refresh can recover a failed read. */
  load() {
    return (this.ready ??= request<Choices>('issue.stages', this.place)
      .then((saved) => {
        this.choices.set(new Map(Object.entries(saved)));
        this.error.set('');
      })
      .catch(() => {
        this.ready = undefined;
        this.error.set('Could not load saved stages. Refresh the ticket systems to try again.');
      }));
  }

  observe(labels: Map<string, string>, schedule: (job: () => Promise<void>) => void) {
    const known = this.labels();
    if ([...labels.keys()].some((name) => !known.has(name))) this.labels.set(new Map([...known, ...labels]));
    if (this.queued || Date.now() < this.retryAfter) return;
    this.queued = true;
    const ready = this.load();
    schedule(async () => {
      await ready;
      try {
        if (!this.ready || !this.active) return;
        const unknown = () =>
          [...this.labels().keys()].filter((name) => !standard(name) && !this.choices().has(name));
        for (let names = unknown(); names.length && this.active; names = unknown()) {
          this.mapping.set(true);
          const batch = names.slice(0, 32);
          const saved = await request<Choices>('issue.stages.map', { ...this.place, names: batch });
          const next = new Map(this.choices());
          for (const name of batch) {
            if (!Object.hasOwn(saved, name)) throw new Error();
            const { auto, manual } = saved[name];
            if (auto) next.set(name, { ...next.get(name), auto });
            else if (manual) next.set(name, { manual });
            else throw new Error();
          }
          this.choices.set(next);
        }
      } catch {
        // No app or no usable answer. The status names and manual controls still work.
        this.retryAfter = Date.now() + 15 * 60_000;
      } finally {
        this.mapping.set(false);
        this.queued = false;
      }
    });
  }

  async set(name: string, select: HTMLSelectElement) {
    const stage = select.value;
    // Keep the last saved value visible if the write fails.
    select.value = this.choices().get(name)?.manual ?? '';
    if (this.saving() || !this.active) return;
    this.saving.set(true);
    this.error.set('');
    try {
      await this.load();
      if (!this.active) return;
      const saved = await request<Choices>('issue.stages.set', { ...this.place, names: [name], stage });
      this.choices.set(new Map(Object.entries(saved)));
    } catch {
      this.error.set('Could not save the stage. Try again.');
    } finally {
      this.saving.set(false);
    }
  }
}

/** Learn each project's labels together, with only one background AI request at a time. */
export class JiraStages {
  readonly projects = signal<readonly ProjectStages[]>([]);
  private queue = Promise.resolve();

  connect(bindings: Binding[]) {
    const old = this.projects();
    const next = bindings
      .filter((b) => b.provider === 'jira')
      .flatMap(({ id, scopes }) =>
        scopes.map(
          (scope) => old.find((p) => p.account === id && p.scope === scope) ?? new ProjectStages(id, scope),
        ),
      );
    for (const p of old) if (!next.includes(p)) p.active = false;
    if (next.length !== old.length || next.some((p, i) => p !== old[i])) this.projects.set(next);
  }

  private project(issue: Issue) {
    return this.projects().find((p) => issue.scope === p.scope && issue.id.startsWith(p.account + '.'));
  }

  restore(issues: Iterable<Issue>) {
    for (const issue of issues) {
      if (issue.source === 'jira' && issue.phase === 'active') void this.project(issue)?.load();
    }
  }

  observe(issues: readonly Issue[]) {
    const groups = new Map<ProjectStages, Map<string, string>>();
    for (const issue of issues) {
      if (issue.source !== 'jira' || (issue.phase !== 'active' && !issue.transitions?.length)) continue;
      const project = this.project(issue);
      if (!project) continue;
      const labels = groups.get(project) ?? new Map();
      const add = (name: string) => {
        const status = key(name);
        if (status && status.length <= 255) labels.set(status, name);
      };
      if (issue.phase === 'active') add(issue.status);
      for (const step of issue.transitions ?? []) if (step.phase === 'active') add(step.name);
      if (labels.size) groups.set(project, labels);
    }
    for (const [project, labels] of groups) {
      project.observe(labels, (job) => (this.queue = this.queue.then(job)));
    }
  }

  apply(issue: Issue): Issue {
    if (issue.source !== 'jira' || (issue.phase !== 'active' && !issue.transitions?.length)) return issue;
    const workflow = this.project(issue)?.workflow();
    return workflow?.size ? { ...issue, workflow } : issue;
  }
}
