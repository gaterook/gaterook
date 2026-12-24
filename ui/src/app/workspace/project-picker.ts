import { NgTemplateOutlet } from '@angular/common';
import { Component, booleanAttribute, computed, input, output } from '@angular/core';
import { GwIcon } from '../kit/icons';
import { GwMenu, GwMenuTrigger, type MenuPick } from '../kit/menu';
import { relevant, type Project } from './model';

/** Marks a choice that the developer still has to make. An empty value means no project. */
export const UNDECIDED = '?';

/**
 * Chooses the work project of an issue (`workspace`), or the project of one run or chat (`repo`).
 * Projects whose task sources match the issue come first.
 */
@Component({
  selector: 'gw-project-picker',
  imports: [GwIcon, GwMenu, GwMenuTrigger, NgTemplateOutlet],
  templateUrl: './project-picker.html',
  host: { class: 'gw-menu-host' },
})
export class ProjectPicker {
  readonly field = input<'workspace' | 'repo'>('repo');
  /** The run belongs to a ticket, even while the ticket itself is still loading. */
  readonly ticket = input(false);
  readonly issue = input<Parameters<typeof relevant>[0]>();
  readonly projects = input.required<readonly Project[]>();
  readonly folders = input<Readonly<Record<string, string>>>({});
  /** The work project assigned to the issue. */
  readonly saved = input('');
  readonly value = input('');
  readonly disabled = input(false);
  /** There is no room for the window of a new project. */
  readonly fixed = input(false, { transform: booleanAttribute });
  readonly picked = output<string>();
  readonly create = output<void>();

  protected readonly title = computed(() =>
    this.field() === 'workspace'
      ? 'Work project'
      : this.ticket()
        ? 'Project for this run'
        : 'Project',
  );
  protected readonly label = computed(() => {
    const project = this.projects().find((p) => p.id === this.value());
    if (project) return project.name;
    if (this.field() === 'workspace') return 'Set project';
    return this.value() === UNDECIDED ? 'Choose project' : 'No Project';
  });
  protected readonly home = computed(() => this.projects().find((p) => p.id === this.saved()));
  protected readonly recommended = computed(() => {
    const issue = this.issue();
    const home = this.home();
    const matching = issue ? this.projects().filter((p) => p !== home && relevant(issue, p)) : [];
    return home ? [home, ...matching] : matching;
  });
  protected readonly others = computed(() => {
    const shown = this.recommended();
    return this.projects().filter((p) => !shown.includes(p));
  });
  protected readonly groups = computed(() => [
    [this.home() ? 'Work project' : 'Matching projects', this.recommended()] as const,
    [this.recommended().length ? 'Other projects' : 'All projects', this.others()] as const,
  ]);
  protected hint(p: Project) {
    const names = p.folders.map((id) => this.folders()[id]).filter(Boolean);
    return (p === this.home() ? 'Assigned · ' : '') + (names.join(', ') || 'No folders');
  }
  protected size(p: Project) {
    const n = p.folders.length;
    return n ? n + (n === 1 ? ' folder' : ' folders') : 'No folders';
  }
  protected pick({ role, value }: MenuPick) {
    if (role === 'menuitem') this.create.emit();
    else this.picked.emit(value);
  }
}
