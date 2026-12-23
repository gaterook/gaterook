import {
  Component,
  ElementRef,
  OnInit,
  booleanAttribute,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { GwIcon } from '../kit/icons';
import { relevant, type Project } from './model';
import { SourceMark } from './parts';
import { plural } from './run-view';
import { SourceNotes } from './tickets/source-notes';
import { TicketsStore, limitText, type Binding, type Issue } from './tickets/tickets-store';

/** The address of an issue in its tracker, which people paste to find it. */
export function issueURL(
  issue: Pick<Issue, 'id' | 'source' | 'scope' | 'key'>,
  bindings: readonly Binding[],
) {
  if (issue.source === 'github')
    return 'https://github.com/' + issue.scope + '/issues/' + issue.key.split('#').at(-1);
  const host = bindings.find((b) => issue.id.startsWith(b.id + '.'))?.host;
  return host ? 'https://' + host + '/browse/' + issue.key : '';
}

/** The ticket that a text names with its key or its address. */
export function issueIn(text: string, issues: readonly Issue[], bindings: readonly Binding[]) {
  const words = new Set(text.toLowerCase().split(/\s+/));
  return issues.find((i) =>
    [i.key, issueURL(i, bindings)].some((name) => name && words.has(name.toLowerCase())),
  );
}

const phases = ['todo', 'active', 'done'];
/** More rows than anyone reads would only slow the search down. */
const ROWS = 60;

/** Finds the task for a message or a chat. */
@Component({
  selector: 'gw-task-picker',
  imports: [GwIcon, SourceMark, SourceNotes],
  templateUrl: './task-picker.html',
})
export class TaskPicker implements OnInit {
  readonly projects = input<readonly Project[]>([]);
  readonly assignments = input<Readonly<Record<string, string>>>({});
  /** Tasks of this project come first. */
  readonly project = input('');
  /** Leaves out the tasks that have a work project. */
  readonly unassigned = input(false, { transform: booleanAttribute });
  /** The id of the task chosen earlier. */
  readonly value = input('');
  /** The unsent message. The search starts with the task that it names. */
  readonly text = input('');
  readonly picked = output<Issue>();
  readonly create = output<void>();

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  protected readonly store = inject(TicketsStore);
  protected readonly query = signal('');
  protected readonly source = signal('');
  protected readonly plural = plural;
  protected readonly limitText = limitText;
  protected readonly systems = [
    ['', 'All'],
    ['jira', 'Jira'],
    ['github', 'GitHub'],
  ] as const;
  private readonly issues = computed(() => {
    const issues = this.store.issues();
    const assignments = this.assignments();
    return this.unassigned() ? issues.filter((i) => !assignments[i.id]) : issues;
  });
  protected readonly both = computed(() => {
    const issues = this.issues();
    return issues.some((i) => i.source === 'jira') && issues.some((i) => i.source === 'github');
  });
  private readonly found = computed(() => {
    const words = this.query().toLowerCase().split(/\s+/).filter(Boolean);
    const source = this.both() ? this.source() : '';
    const bindings = this.store.bindings();
    const project = this.projects().find((p) => p.id === this.project());
    const rank = (i: Issue) => {
      const phase = phases.indexOf(i.phase);
      const own = !!project && (this.assignments()[i.id] === project.id || relevant(i, project));
      return (i.phase === 'done' ? 20 : 0) + (own ? 0 : 10) + phase;
    };
    return this.issues()
      .filter((i) => {
        if (source && i.source !== source) return false;
        const text = [i.key, i.title, i.scope, issueURL(i, bindings)].join(' ').toLowerCase();
        return words.every((word) => text.includes(word));
      })
      .map((issue) => ({ issue, rank: rank(issue) }))
      .sort((a, b) => a.rank - b.rank)
      .map(({ issue }) => issue);
  });
  protected readonly count = computed(() => this.found().length);
  protected readonly rows = computed(() => this.found().slice(0, ROWS));

  ngOnInit() {
    this.query.set(issueIn(this.text(), this.issues(), this.store.bindings())?.key ?? '');
  }

  protected hint(i: Issue) {
    return [i.key, this.store.scopeName(i), i.status].join(' · ');
  }
  protected keydown(e: KeyboardEvent) {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      if (this.count() === 1) this.picked.emit(this.rows()[0]);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      this.items()[0]?.focus();
    }
  }
  protected move(e: KeyboardEvent) {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const items = this.items();
    const at = items.indexOf(e.target as HTMLElement) + (e.key === 'ArrowDown' ? 1 : -1);
    if (at < 0) this.host.querySelector('input')?.focus();
    else items[Math.min(at, items.length - 1)]?.focus();
  }
  private items() {
    return Array.from(this.host.querySelectorAll<HTMLElement>('#matches button'));
  }
}
