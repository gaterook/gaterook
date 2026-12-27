import { Component, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { GwDialog } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { BusyButton } from '../parts';
import { AssistStore, kindNames, kinds, levelNames, levels, sources, type Kind, type Level, type Source } from './assist-store';
import { Saving } from './saving';

type Step = 'level' | 'source' | 'kinds';
const titles: Readonly<Record<Step, string>> = {
  level: 'How far should Assist go by itself?',
  source: 'Which new tasks may it take?',
  kinds: 'What should it look for?',
};

/** The questions before the first start, one at a time, and the one that turns on Autopilot later. */
@Component({
  selector: 'gw-assist-window',
  imports: [BusyButton, GwDialog, GwIcon],
  templateUrl: './assist-window.html',
})
export class AssistWindow {
  private readonly store = inject(AssistStore);
  private readonly dialog = viewChild.required(GwDialog);
  protected readonly saving = new Saving();
  protected readonly levels = levels;
  protected readonly levelNames = levelNames;
  protected readonly sources = sources;
  protected readonly sourceNames = Object.keys(sources) as readonly Source[];
  protected readonly kinds = kinds;
  protected readonly kindNames = kindNames;

  protected readonly about = signal<'setup' | 'autopilot'>('setup');
  protected readonly level = signal<Level>('review');
  protected readonly source = signal<Source>('mine');
  protected readonly chosen = signal<ReadonlySet<Kind>>(new Set());
  private readonly at = signal(0);
  private readonly steps = computed<readonly Step[]>(() =>
    this.about() === 'autopilot' ? ['source'] : this.level() === 'autopilot' ? ['level', 'source', 'kinds'] : ['level', 'kinds'],
  );
  protected readonly step = computed(() => this.steps()[this.at()]);
  protected readonly last = computed(() => this.at() === this.steps().length - 1);
  protected readonly first = computed(() => this.at() === 0);
  protected readonly title = computed(() => (this.about() === 'autopilot' ? 'Turn on Autopilot?' : titles[this.step()]));
  protected readonly place = computed(() =>
    this.about() === 'autopilot' ? '' : `Question ${this.at() + 1} of ${this.steps().length}`,
  );
  protected readonly confirm = computed(() =>
    this.about() === 'autopilot' ? 'Turn on Autopilot' : this.last() ? 'Turn on' : 'Next',
  );

  constructor() {
    effect(() => {
      const about = this.store.asks();
      if (about) untracked(() => this.ask(about));
    });
  }

  private ask(about: 'setup' | 'autopilot') {
    this.store.asks.set(undefined);
    const { level = 'review', source = 'mine', kinds = kindNames } = this.store.view() ?? {};
    this.about.set(about);
    this.level.set(level);
    this.source.set(source);
    this.chosen.set(new Set(kinds));
    this.at.set(0);
    this.saving.error.set('');
    // The panel closes with this press, and the focus returns to its button.
    const { activeElement: from } = document;
    const panel = from?.closest('#assist')?.querySelector<HTMLElement>('button');
    this.dialog().openAfterRender(panel ?? (from as HTMLElement | null));
  }
  protected look(kind: Kind, on: boolean) {
    this.chosen.update((all) => new Set(on ? [...all, kind] : [...all].filter((other) => other !== kind)));
  }
  protected back() {
    this.at.update((at) => at - 1);
    this.focus();
  }
  protected async next() {
    if (!this.last()) {
      this.at.update((at) => at + 1);
      return this.focus();
    }
    const source = this.source();
    const change =
      this.about() === 'autopilot'
        ? // Autopilot counts for every project from now on. Settings can hold one back.
          { level: 'autopilot' as const, source, on: true, projects: this.everywhere() }
        : {
            ready: true,
            on: true,
            level: this.level(),
            source,
            kinds: kindNames.filter((kind) => this.chosen().has(kind)),
          };
    if (await this.saving.run(() => this.store.save(change))) this.dialog().close('saved');
  }
  private everywhere() {
    const { projects = {} } = this.store.view() ?? {};
    return Object.fromEntries(Object.entries(projects).map(([id, { level: _level, ...rest }]) => [id, rest]));
  }
  protected close() {
    this.dialog().close();
  }
  /** The first field of the next question gets the focus. */
  private focus() {
    setTimeout(() => this.dialog().element.querySelector<HTMLElement>('.gw-dialog__body input:checked, .gw-dialog__body input')?.focus());
  }
}
