import { Component, computed, inject, input, signal, viewChild } from '@angular/core';
import { GwDialog } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import type { Agent, Project } from '../model';
import { BusyButton, agentName } from '../parts';
import {
  AssistStore,
  guardNames,
  guards,
  includes,
  kindNames,
  kinds,
  levelNames,
  levels,
  sources,
  times,
  type AssistSettings as Settings,
  type AssistedProject,
  type Guard,
  type Kind,
  type Level,
  type Source,
  type Times,
} from './assist-store';
import { Counts, Saving } from './saving';

/** How far Assist goes in each project, what it leaves to the person and which apps it uses. */
@Component({
  selector: 'gw-assist-settings',
  imports: [BusyButton, Counts, GwDialog, GwIcon],
  templateUrl: './assist-settings.html',
  host: { '[style.display]': '"contents"' },
})
export class AssistSettingsPage {
  readonly projects = input.required<readonly Project[]>();
  /** The connected apps. */
  readonly apps = input<readonly Agent[]>([]);
  private readonly store = inject(AssistStore);
  private readonly dialog = viewChild.required(GwDialog);
  protected readonly saving = new Saving();
  protected readonly writing = new Saving();
  protected readonly view = this.store.view;
  protected readonly takes = this.store.takes;
  protected readonly levels = levels;
  protected readonly sources = sources;
  protected readonly sourceNames = Object.keys(sources) as readonly Source[];
  protected readonly guards = guards;
  protected readonly guardNames = guardNames;
  protected readonly kinds = kinds;
  protected readonly kindNames = kindNames;
  protected readonly parts = [0, 10, 25, 40, 60];
  protected readonly times = times;
  protected readonly timeNames = Object.keys(times) as readonly Times[];
  protected readonly hours = Array.from({ length: 24 }, (_, hour) => ({ hour, name: String(hour).padStart(2, '0') + ':00' }));

  /** No project goes further than Assist as a whole. */
  protected readonly possible = computed(() => levelNames.filter((name) => includes(this.view()?.level ?? 'ideas', name)));
  protected readonly testers = computed(() => {
    const { agent = '' } = this.view()?.tester ?? {};
    const list = this.apps().map(({ id, name }) => ({ id, name }));
    // The chosen app can be disconnected at the moment.
    return agent && !list.some(({ id }) => id === agent) ? [...list, { id: agent, name: agentName(agent) }] : list;
  });
  protected readonly open = signal<Project | undefined>(undefined);
  protected readonly tests = signal('');
  protected readonly release = signal('');
  protected readonly released = signal(true);

  protected levelOf = (project: string) => this.store.levelOf(project);
  protected setUp() {
    this.store.asks.set('setup');
  }
  protected save(change: Partial<Settings>) {
    return this.saving.run(() => this.store.save(change));
  }
  protected limit(project: string, level: string) {
    // The same level as everywhere is no limit, so a higher one later counts here as well.
    const own = level === this.view()?.level ? undefined : (level as Level);
    void this.save({ projects: this.changed(project, { level: own }) });
  }
  private changed(project: string, change: AssistedProject) {
    const { projects = {} } = this.view() ?? {};
    return { ...projects, [project]: { ...projects[project], ...change } };
  }
  protected guard(name: Guard, on: boolean) {
    const now = this.view()?.guards ?? [];
    void this.save({ guards: guardNames.filter((other) => (other === name ? on : now.includes(other))) });
  }
  protected look(name: Kind, on: boolean) {
    const now = this.view()?.kinds ?? [];
    void this.save({ kinds: kindNames.filter((other) => (other === name ? on : now.includes(other))) });
  }
  protected test(agent: string) {
    void this.save({ tester: { agent, model: '', effort: '' } });
  }

  protected guide(project: Project) {
    const { tests = '', release = '', unreleased = false } = this.view()?.projects[project.id] ?? {};
    this.open.set(project);
    this.tests.set(tests);
    this.release.set(release);
    this.released.set(!unreleased);
    this.writing.error.set('');
    this.dialog().openAfterRender();
  }
  protected async write() {
    const project = this.open();
    if (!project) return;
    const change = { tests: this.tests().trim(), release: this.release().trim(), unreleased: !this.released() };
    if (await this.writing.run(() => this.store.save({ projects: this.changed(project.id, change) }))) this.dialog().close('saved');
  }
  protected close() {
    this.dialog().close();
  }
}
