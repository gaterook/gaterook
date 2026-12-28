import { Component, computed, inject, input, output, signal, viewChild } from '@angular/core';
import { GwCopy } from '../../kit/copy';
import { GwDialog } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { GwModelPicker } from '../../pages/task/model-picker';
import { MODEL_TTL_MS, modelAge, runModels, type Agent, type Choice, type Project } from '../model';
import { BusyButton, agentName } from '../parts';
import { Setting, SettingGroup } from '../setting';
import {
  AssistStore,
  commandOf,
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
  type Hook,
  type Kind,
  type Level,
  type Source,
  type Times,
} from './assist-store';
import { Counts, Saving } from './saving';

/** The groups of the page by the settings that are in them. */
const groups: Partial<Record<keyof Settings, keyof Settings>> = {
  on: 'level',
  slots: 'source',
  own: 'source',
  tester: 'worker',
  keep: 'worker',
  times: 'kinds',
  hour: 'kinds',
};

/**
 * Whether Assist works and how far it goes, which tasks it takes, who does them, what it leaves to the person, where that
 * is different, and what it looks for. A choice that counts for nothing at the chosen level is not there.
 */
@Component({
  selector: 'gw-assist-settings',
  imports: [BusyButton, Counts, GwCopy, GwDialog, GwIcon, GwModelPicker, Setting, SettingGroup],
  templateUrl: './assist-settings.html',
  host: { '[style.display]': '"contents"' },
})
export class AssistSettingsPage {
  readonly projects = input.required<readonly Project[]>();
  /** The connected apps. */
  readonly apps = input<readonly Agent[]>([]);
  readonly modelsLoading = input<(app: string) => boolean>(() => false);
  /** The list of models of an app is old or missing. */
  readonly needsModels = output<string>();
  private readonly store = inject(AssistStore);
  private readonly dialog = viewChild.required<GwDialog>('guides');
  private readonly script = viewChild.required<GwDialog>('script');
  protected readonly saving = new Saving();
  protected readonly writing = new Saving();
  protected readonly view = this.store.view;
  protected readonly levels = levels;
  protected readonly levelNames = levelNames;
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
  protected readonly merges = computed(() => this.possible().includes('merge'));
  private readonly work = [
    {
      key: 'worker',
      icon: 'bot',
      title: 'New tasks',
      hint: 'Those that Assist begins by itself',
      label: 'AI app for new tasks',
      usual: 'The app that you used last',
    },
    {
      key: 'tester',
      icon: 'flask-conical',
      title: 'Tests and releases',
      hint: 'Also the look around for ideas',
      label: 'AI app that tests',
      usual: 'Another app than wrote it',
    },
  ] as const;
  /** Below Autopilot no task begins by itself. An app that the person has chosen stays in sight. */
  protected readonly jobs = computed(() => {
    const { level, worker } = this.view()!;
    return this.work.filter(({ key }) => key !== 'worker' || level === 'autopilot' || worker.agent);
  });
  protected offered(agent: string) {
    const list = this.apps().map(({ id, name }) => ({ id, name }));
    // The chosen app can be disconnected at the moment.
    return agent && !list.some(({ id }) => id === agent) ? [...list, { id: agent, name: agentName(agent) }] : list;
  }
  protected appOf = (agent: string) => this.apps().find(({ id }) => id === agent);
  protected modelsOf = (app: Agent) => (modelAge(app) < MODEL_TTL_MS ? runModels(app) : []);
  /** The level stays while the other model has it. */
  protected withModel(app: Agent, { effort }: Choice, model: string): Choice {
    const levels = app.modelEfforts?.[model || (app.defaultModel ?? '')] ?? app.efforts ?? [];
    return { agent: app.id, model, effort: levels.includes(effort) ? effort : '' };
  }
  protected readonly open = signal<Project | undefined>(undefined);
  protected readonly tests = signal('');
  protected readonly release = signal('');
  protected readonly released = signal(true);

  protected levelOf = (project: string) => this.store.levelOf(project);
  protected setUp() {
    this.store.asks.set('setup');
  }
  /** The group with the setting that the person has changed last. */
  private readonly tried = signal<keyof Settings>('level');
  protected save(change: Partial<Settings>) {
    if (!this.saving.busy()) this.note(change);
    return this.saving.run(() => this.store.save(change));
  }
  protected pick(level: Level) {
    this.note({ level });
    this.store.reach(level, this.saving);
  }
  private note(change: Partial<Settings>) {
    const [name] = Object.keys(change) as (keyof Settings)[];
    this.tried.set(groups[name] ?? name);
  }
  protected problem = (group: keyof Settings) => (this.tried() === group ? this.saving.error() : '');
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
  protected hire(job: 'worker' | 'tester', choice: Choice) {
    void this.save({ [job]: choice });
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

  /** The hook in the dialog, and the name that it had before. */
  protected readonly hook = signal<Hook>({ name: '', project: '' });
  protected readonly renamed = signal('');
  protected readonly scripting = new Saving();
  protected nameOf = (id: string) => this.projects().find((project) => project.id === id)?.name ?? '';
  protected commandFor(name: string) {
    const { door = '' } = this.view() ?? {};
    return door ? commandOf(door, name) : '';
  }
  protected editHook(hook: Hook = { name: '', project: this.projects()[0]?.id ?? '' }) {
    this.hook.set(hook);
    this.renamed.set(hook.name);
    this.scripting.error.set('');
    this.script().openAfterRender();
  }
  protected change(change: Partial<Hook>) {
    this.hook.update((hook) => ({ ...hook, ...change }));
  }
  protected async writeHook() {
    const { project, look = '', ...rest } = this.hook();
    const name = rest.name.trim();
    const hooks = this.view()?.hooks ?? [];
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(name)) return this.scripting.error.set('Use small letters, digits and hyphens, for example deployed.');
    if (name !== this.renamed() && hooks.some((hook) => hook.name === name)) return this.scripting.error.set('There is a hook with this name already.');
    const next = { name, project, look: look.trim() };
    const changed = this.renamed() ? hooks.map((hook) => (hook.name === this.renamed() ? next : hook)) : [...hooks, next];
    if (await this.scripting.run(() => this.store.save({ hooks: changed }))) this.script().close('saved');
  }
  protected removeHook({ name }: Hook) {
    void this.save({ hooks: this.view()!.hooks.filter((hook) => hook.name !== name) });
  }
}
