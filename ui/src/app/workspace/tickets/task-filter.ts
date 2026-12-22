import {
  afterNextRender,
  Component,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { GwDialog } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { type Field, type Names, TaskView, facets, nameOf, options, toggle } from './task-view';
import { TicketsStore } from './tickets-store';

/** A longer list of people can be searched. */
const PEOPLE = 6;

/** Chooses the values that the task list shows. The list follows once the person applies them. */
@Component({
  selector: 'gw-task-filter',
  imports: [FormsModule, GwDialog, GwIcon],
  templateUrl: './task-filter.html',
})
export class TaskFilter {
  readonly names = input.required<Names>();
  readonly dismiss = output<void>();

  private readonly store = inject(TicketsStore);
  private readonly dialog = viewChild.required(GwDialog);
  protected readonly view = inject(TaskView);
  protected readonly nameOf = nameOf;
  protected readonly selected = linkedSignal(() => this.view.current().choices);
  protected readonly mine = linkedSignal(this.view.mineByDefault);
  protected readonly person = signal('');
  protected readonly fields = computed(() =>
    facets
      .map(([key, name]) => {
        const all = options(this.store.issues(), key, this.view.current(), this.names());
        const query = key === 'assignees' ? this.person().trim().toLowerCase() : '';
        return {
          key,
          name,
          searchable: key === 'assignees' && all.length > PEOPLE,
          options: query ? all.filter((value) => value.toLowerCase().includes(query)) : all,
        };
      })
      .filter((field) => field.options.length || field.key === 'assignees'),
  );

  constructor() {
    afterNextRender(() => this.dialog().open());
  }

  protected choose(field: Field, value: string) {
    this.selected.update((choices) => toggle(choices, field, value));
  }

  protected changeDefault(mine: boolean) {
    this.mine.set(mine);
    this.selected.update((choices) => {
      const { assignees, ...rest } = choices;
      if (mine) return { ...rest, assignees: ['You'] };
      return assignees?.join() === 'You' ? rest : choices;
    });
  }

  protected async apply() {
    const mine = this.mine();
    const choices = this.selected();
    if (mine !== this.view.mineByDefault() && !(await this.view.saveDefault(mine))) return;
    this.view.update({ choices });
    this.dialog().returnTo = document.getElementById('task-filters');
    this.close();
  }

  protected close() {
    this.dialog().close();
  }
}
