import {
  afterNextRender,
  Component,
  computed,
  ElementRef,
  inject,
  Injector,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { GwDialog } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { type Filter, type Names, TaskView, describe } from './task-view';
import { TicketsStore } from './tickets-store';

/** The filters that the person keeps. A second step names the filter of the list to keep it too. */
@Component({
  selector: 'gw-saved-filters',
  imports: [FormsModule, GwDialog, GwIcon],
  templateUrl: './saved-filters.html',
})
export class SavedFilters {
  readonly names = input.required<Names>();
  /** There is nothing to save yet, and the person wants to choose something. */
  readonly chooseFilters = output<void>();
  readonly dismiss = output<void>();

  private readonly store = inject(TicketsStore);
  private readonly injector = inject(Injector);
  private readonly dialog = viewChild.required(GwDialog);
  private readonly field = viewChild<ElementRef<HTMLInputElement>>('field');
  protected readonly view = inject(TaskView);
  protected readonly naming = signal(false);
  protected readonly name = signal('');
  protected readonly problem = signal('');
  protected readonly summary = computed(() => describe(this.view.current(), this.names()));
  protected readonly unsaved = computed(() => !!this.summary() && !this.view.matching());
  protected readonly rows = computed(() =>
    this.view.saved().map(({ name, view }) => ({
      name,
      view,
      summary: describe(view, this.names()),
      connected:
        !view.source || this.store.bindings().some((binding) => binding.provider === view.source),
    })),
  );

  constructor() {
    // An error that stopped the reading stays until the person tries again.
    if (this.view.ready()) this.view.error.set('');
    afterNextRender(() => this.dialog().open());
  }

  protected use(view: Filter) {
    this.view.current.set(view);
    this.close();
  }

  protected async remove(name: string) {
    if (await this.view.remove(name)) this.close();
  }

  protected startNaming() {
    this.view.error.set('');
    this.naming.set(true);
    afterNextRender(() => this.focusName(), { injector: this.injector });
  }

  protected rename(name: string) {
    this.name.set(name);
    this.problem.set('');
  }

  protected enter(event: Event) {
    if ((event as KeyboardEvent).isComposing) return;
    event.preventDefault();
    void this.save();
  }

  protected async save() {
    this.problem.set(this.view.nameProblem(this.name()));
    if (!this.problem() && (await this.view.save(this.name()))) this.close();
    else this.focusName();
  }

  protected close(next = '') {
    this.dialog().close(next);
  }

  protected left(next: string) {
    if (next === 'choose') this.chooseFilters.emit();
    else this.dismiss.emit();
  }

  private focusName() {
    this.field()?.nativeElement.focus();
  }
}
