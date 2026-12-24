import {
  Component,
  DestroyRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { GwDialog } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { request } from '../client';
import { MOST_FILES } from '../attachments';
import type { Attachment, Project, Selection } from '../model';
import { AgentMark, BusyButton, agentName } from '../parts';
import { REQUEST_LIMIT, TicketDraft, type Proposal } from './ticket-draft';
import { described, noPicks, type Metadata, type Picks } from './ticket-edit';
import { TicketFields } from './ticket-fields';
import { TicketFiles } from './ticket-files';
import { ticketIcons } from './ticket-icons';
import { TicketStart, type StartSetup, type UsualProject } from './ticket-start';
import { TicketText } from './ticket-text';
import {
  Binding,
  Issue,
  Provider,
  TicketsStore,
  failure,
  hasError,
  systemName,
} from './tickets-store';

/** What the window for a new ticket starts from. */
export interface TicketOrigin {
  /**
   * Where the ticket goes once it exists: into the lists alone, into the message that is being written, or to the chat
   * on screen, which gets a link to it.
   */
  readonly purpose: 'list' | 'attach' | 'link';
  /** What the person already wrote about it. */
  readonly text: string;
  /** The files of that message. They go to the ticket only when the person says so, and never into a draft. */
  readonly files: readonly Attachment[];
  /** The connected AI apps with their accounts. */
  readonly apps: readonly { readonly id: string; readonly label: string }[];
  /** The app that writes the ticket, unless the person picks another one. */
  readonly preferred: string;
  /** It begins at once with the words that are there already. */
  readonly drafted?: boolean;
  /** Where the project in front takes its tickets from, as `tracker:scope`. */
  readonly sources: readonly string[];
  readonly setup?: StartSetup;
  /** Who starts to work on the ticket, and how. Without a connected app nobody can. */
  readonly worker?: { readonly agent: string; readonly mode: string };
}
export interface CreatedTicket {
  readonly issue: Issue;
  /** The window stays open for the next one. */
  readonly another: boolean;
  /** What the ticket gets now. */
  readonly files: readonly Attachment[];
  /** Where the work starts. */
  readonly start?: { readonly project: string; readonly rows: readonly Selection[] };
}
/** The part of the form that an AI app writes. */
interface Words {
  readonly title: string;
  readonly body: string;
}
/** What the person can do with the form. */
type Creation = 'create' | 'start';

/** The longest title that a tracker takes, and the length that a title taken from a longer text has at most. */
const TITLES = { jira: 255, github: 256 };
const HEADLINE = 120;
/** A shorter title alone is most likely the whole ticket. */
const ROUGH = 40;

/** A title from the start of a text: its first line, as far as whole sentences or words of it fit. */
export function headline(text: string) {
  const line = text.trim().split('\n', 1)[0].trim();
  if (line.length <= HEADLINE) return line;
  const start = line.slice(0, HEADLINE - 1);
  const sentence = Math.max(...['. ', '! ', '? ', '; '].map((end) => start.lastIndexOf(end)));
  if (sentence > HEADLINE / 3) return start.slice(0, sentence + 1);
  const word = start.lastIndexOf(' ');
  return start.slice(0, word > 0 ? word : undefined) + '…';
}
/** A text as the form holds it. The description repeats nothing that the title says alone. */
const wordsOf = (text: string): Words => {
  const all = text.trim();
  const title = headline(all);
  return { title, body: all === title ? '' : all };
};
const sameWords = (a: Words, b?: Words) => a.title === b?.title && a.body === b.body;

/**
 * Creates a ticket. The form is ready at once, and a title is enough. A connected AI app can write the ticket from the
 * words in it meanwhile, with one question at most. It fills in the same form and never holds it up, and only the
 * buttons of the form create something.
 */
@Component({
  selector: 'gw-new-ticket',
  imports: [
    AgentMark,
    BusyButton,
    FormsModule,
    GwDialog,
    GwIcon,
    GwMenu,
    GwMenuTrigger,
    NgTemplateOutlet,
    TicketFields,
    TicketFiles,
    TicketStart,
    TicketText,
  ],
  providers: [ticketIcons],
  templateUrl: './new-ticket.html',
})
export class NewTicket {
  readonly store = inject(TicketsStore);
  private readonly injector = inject(Injector);

  readonly origin = input.required<TicketOrigin>();
  readonly projects = input<readonly Project[]>([]);
  readonly folders = input<Readonly<Record<string, string>>>({});
  /** The project that the last work on a ticket of the same tracker project went to. */
  readonly usual = input<UsualProject>(() => '');
  readonly created = output<CreatedTicket>();
  readonly settings = output<void>();
  readonly dismiss = output<void>();

  readonly dialog = viewChild.required(GwDialog);
  readonly editor = viewChild(TicketText);
  private readonly start = viewChild(TicketStart);

  readonly summary = signal('');
  readonly body = signal('');
  private readonly words = computed<Words>(() => ({ title: this.summary(), body: this.body() }));

  readonly draft = new TicketDraft();
  private readonly picked = signal('');
  /** What Create and start does, for its tooltip. */
  protected readonly starts = computed(() => {
    const { worker } = this.origin();
    if (!worker) return 'Connect a coding app to start with it';
    return `Starts ${agentName(worker.agent)} · ${worker.mode} (⇧⌘↵)`;
  });
  readonly app = computed<TicketOrigin['apps'][number] | undefined>(() => {
    const { apps, preferred } = this.origin();
    const find = (id: string) => apps.find((app) => app.id === id);
    return find(this.picked()) ?? find(preferred) ?? apps[0];
  });
  protected readonly writer = computed(() => agentName(this.app()?.id ?? ''));
  /** What the app wrote last. */
  readonly proposal = signal<Proposal | undefined>(undefined);
  /** The person's words before the first draft took their place, and the form as the last draft has filled it in. */
  private readonly own = signal<Words | undefined>(undefined);
  private readonly filled = signal<Words | undefined>(undefined);
  /** The person has gone on writing meanwhile, so the draft waits until they want it. */
  readonly waits = signal(false);
  /** A draft in the form can be taken back until the person changes it. */
  protected readonly undoable = computed(
    () => !!this.own() && !this.waits() && sameWords(this.words(), this.filled()),
  );
  /** What the app would like to know. The draft is complete without an answer. */
  protected readonly question = computed(() =>
    this.draft.busy() || this.waits() ? undefined : this.proposal()?.question,
  );
  readonly answer = signal('');
  /** The words that the last draft was written from. An answer goes with them. */
  private request = '';
  /** The app that has started early. */
  private early = '';

  /** The files that go to the ticket. */
  readonly files = signal<readonly Attachment[]>([]);
  /** The files of the message that stay with it. */
  protected readonly local = computed(() =>
    this.origin().files.filter((file) => !this.files().some(({ id }) => id === file.id)),
  );

  readonly selected = signal<Provider>('jira');
  /** The account that the ticket goes to. */
  private readonly account = signal('');
  readonly binding = computed(() => this.store.bindings().find((b) => b.id === this.account()));
  protected readonly tracker = computed(() => systemName(this.selected()));
  protected readonly longest = computed(() => TITLES[this.selected()]);
  readonly scope = signal('');
  readonly error = signal('');
  readonly notice = signal('');
  readonly loading = signal(false);
  private reading = Promise.resolve();
  /** The button whose work is under way. */
  readonly saving = signal<Creation | undefined>(undefined);
  readonly uncertain = signal(false);
  readonly metadata = signal<Metadata | undefined>(undefined);
  readonly fields = signal(noPicks());
  /** The person has picked the type. A draft leaves it alone from then on. */
  private typed = false;
  /** What the choice of a work project depends on. Typing a title does not change it. */
  protected readonly subject = signal<Pick<Issue, 'source' | 'scope' | 'key' | 'title'>>({
    source: 'jira',
    scope: '',
    key: '',
    title: '',
  });
  private revision = 0;
  another = false;

  /** The fields of the project can still be on their way, because a press waits for them. */
  protected readonly ready = computed(
    () => !!this.binding() && (!!this.metadata() || this.loading()) && !this.uncertain(),
  );

  constructor() {
    let begun = false;
    effect(() => {
      const bindings = this.store.bindings();
      untracked(() => {
        if (begun && this.binding()?.scopes.includes(this.scope())) return;
        const { binding, scope } = this.first(bindings) ?? {};
        if (!binding) return;
        this.switchProvider(binding, scope);
        if (!begun) this.begin();
        begun = true;
      });
    });
    // An app takes seconds to start. That happens while the person writes something that it could work with.
    effect(() => {
      const app = this.app()?.id ?? '';
      const rough = !!this.body().trim() || this.summary().length >= ROUGH;
      if (!rough || app === this.early || this.draft.busy() || this.proposal()) return;
      this.early = app;
      if (app) this.draft.prepare(app);
    });
    afterNextRender(() => {
      this.dialog().open();
      if (!this.store.ready()) void this.store.refresh();
    });
    inject(DestroyRef).onDestroy(() => this.draft.cancel());
  }

  private begin() {
    const { text, drafted } = this.origin();
    this.fill(wordsOf(text));
    this.aim();
    if (drafted) this.write();
    this.focus('#summary');
  }
  private focus(selector: string) {
    afterNextRender(
      () => {
        const { element } = this.dialog();
        if (element.open) element.querySelector<HTMLElement>(selector)?.focus();
      },
      { injector: this.injector },
    );
  }
  /** The pressed button makes room for the next one. The keys of the form work again from the description. */
  protected goOn() {
    this.focus('#description');
  }
  private fill({ title, body }: Words) {
    this.summary.set(title);
    this.body.set(body);
  }
  /** Points at the title when it has nothing to read in it, or more than the tracker takes. */
  private titled() {
    const title = this.summary().trim();
    const most = this.longest();
    if (title && title.length <= most) return true;
    const field = this.dialog().element.querySelector<HTMLInputElement>('#summary');
    if (field) {
      if (!title) field.value = '';
      field.setCustomValidity(title ? `Use at most ${most} characters.` : '');
      field.focus();
      field.reportValidity();
      field.setCustomValidity('');
    }
    return false;
  }

  /** The keys that send a text. A held key and an unfinished word do not. */
  protected key(e: Event, send: () => void) {
    if (!(e instanceof KeyboardEvent) || e.isComposing) return;
    e.preventDefault();
    if (!e.repeat) send();
  }
  /** Works from every field. The description keeps Enter for its lines. */
  protected shortcut(e: KeyboardEvent) {
    if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey) || e.altKey) return;
    const { purpose, worker } = this.origin();
    if (e.shiftKey && (purpose === 'link' || !worker)) return;
    this.key(e, () => void this.create(e.shiftKey ? 'start' : 'create'));
  }
  /** Files that came with the message. */
  protected share() {
    this.files.update((files) => [...files, ...this.local()].slice(0, MOST_FILES));
  }
  /** A field of one line would run the lines of a longer text together and cut it off. */
  protected paste(e: ClipboardEvent) {
    const text = e.clipboardData?.getData('text/plain').trim() ?? '';
    if (e.defaultPrevented || (!text.includes('\n') && text.length <= HEADLINE)) return;
    e.preventDefault();
    e.stopPropagation();
    const { title } = wordsOf(text);
    if (!this.summary().trim()) this.summary.set(title);
    this.body.update((before) => [before.trim(), text].filter(Boolean).join('\n\n'));
  }

  protected pickApp(id: string) {
    this.picked.set(id);
  }
  /** What the person has written, without the title where the description starts with it. */
  private get wording() {
    const title = this.summary().trim();
    const body = this.body().trim();
    return body.startsWith(title.replace(/…$/, ''))
      ? body || title
      : [title, body].filter(Boolean).join('\n\n');
  }
  protected readonly tooLong = computed(
    () => this.summary().length + this.body().length > REQUEST_LIMIT,
  );
  /** Lets the app write the ticket from the words in the form, or write it again with the answer to its question. */
  write(answer = '') {
    const app = this.app();
    const question = answer ? this.proposal()?.question : undefined;
    if (!question) this.request = this.wording;
    if (!app || !this.request || this.request.length > REQUEST_LIMIT) return;
    const before = this.words();
    this.early = app.id;
    this.waits.set(false);
    void this.draft.write(app.id, this.request, question, answer).then((proposal) => {
      if (!proposal) return;
      this.proposal.set(proposal);
      this.answer.set('');
      // The answer to a question takes a session of its own.
      if (proposal.question) this.draft.prepare(app.id);
      if (sameWords(this.words(), before)) this.apply();
      else this.waits.set(true);
    });
  }
  reply(answer = this.answer().trim()) {
    if (answer) this.write(answer);
  }
  protected readonly answered = () => {
    this.reply();
    this.goOn();
  };
  /** Puts the draft into the form. */
  apply() {
    const proposal = this.proposal();
    if (!proposal) return;
    if (!sameWords(this.words(), this.filled())) this.own.set(this.words());
    this.waits.set(false);
    const words = { title: proposal.title, body: this.proposed(proposal) };
    this.fill(words);
    this.filled.set(words);
    if (!this.typed) this.pick({ type: this.kind(this.metadata()) });
    this.aim();
  }
  /** Brings back what the person wrote. */
  protected undo() {
    const own = this.own();
    this.forget();
    if (own) this.fill(own);
    if (!this.typed) this.pick({ type: this.kind(this.metadata()) });
    this.focus('#summary');
  }
  private forget() {
    this.proposal.set(undefined);
    this.own.set(undefined);
    this.filled.set(undefined);
    this.waits.set(false);
    this.answer.set('');
  }
  /** Each tracker shows a list of criteria in its own way. */
  private proposed({ description, criteria }: Proposal) {
    return described(this.selected(), '', description, criteria.join('\n'));
  }
  private kind(metadata?: Metadata) {
    const types = metadata?.types ?? [];
    const named = (name?: string) => types.find((t) => t.name === name);
    return (named(this.proposal()?.type) ?? named('Task') ?? types[0])?.id ?? '';
  }
  private aim() {
    const scope = this.scope();
    this.subject.set({ source: this.selected(), scope, key: scope, title: this.summary() });
  }

  /** The project in front decides first, then the place of the last new ticket. */
  private first(bindings: Binding[]) {
    const usual = this.store.usual();
    const options = usual
      ? [usual.binding, ...bindings.filter((b) => b !== usual.binding)]
      : bindings;
    for (const binding of options) {
      const scope = binding.scopes.find((s) =>
        this.origin().sources.includes(binding.provider + ':' + s),
      );
      if (scope) return { binding, scope };
    }
    return usual;
  }
  switchProvider(binding: Binding, scope = binding.scopes[0]) {
    this.selected.set(binding.provider);
    this.account.set(binding.id);
    this.editor()?.unlink();
    const proposal = this.proposal();
    if (proposal && this.body() === this.filled()?.body) {
      this.body.set(this.proposed(proposal));
      this.filled.set(this.words());
    }
    void this.destination(scope);
  }
  private pick(change: Partial<Picks>) {
    this.fields.update((fields) => ({ ...fields, ...change }));
  }
  protected choose(change: Partial<Picks>) {
    this.typed ||= change.type !== undefined;
    this.pick(change);
  }
  destination(scope: string) {
    this.scope.set(scope);
    this.typed = false;
    this.aim();
    this.error.set('');
    const known = this.store.offered(this.account(), scope);
    this.metadata.set(known);
    this.fields.set(known ? this.usualPicks(known) : noPicks());
    this.loading.set(!known);
    const read = this.read(scope, ++this.revision);
    // What the tracker offered last time is enough to go on with. It checks the choice in any case.
    return (this.reading = known ? Promise.resolve() : read);
  }
  private async read(scope: string, rev: number, age?: number) {
    try {
      const metadata = await this.store.offer(this.account(), scope, age);
      const known = this.metadata();
      if (rev !== this.revision || metadata === known) return;
      this.fields.update((fields) =>
        known ? this.still(metadata, fields) : this.usualPicks(metadata),
      );
      this.metadata.set(metadata);
    } catch (e) {
      if (rev === this.revision && !this.metadata()) this.error.set(failure(e));
    } finally {
      if (rev === this.revision) this.loading.set(false);
    }
  }
  /** What a new ticket begins with. */
  private usualPicks(metadata: Metadata): Picks {
    const { priorities, assignees, me } = metadata;
    return {
      ...noPicks(),
      type: this.kind(metadata),
      priority: priorities?.find((p) => p.name === 'Medium')?.id ?? '',
      // The task list starts with the person's own tasks, and the next one belongs there as well.
      assignees: assignees?.some((a) => a.id === me) ? [me!] : [],
    };
  }
  /** The choice of the person, as far as the tracker still offers it. */
  private still(metadata: Metadata, picks: Picks): Picks {
    const usual = this.usualPicks(metadata);
    const has = (options: Metadata[keyof Metadata], id: string) =>
      Array.isArray(options) && options.some((option) => String(option.id) === id);
    const one = (options: Metadata[keyof Metadata], id: string, other = '') =>
      !id || has(options, id) ? id : other;
    return {
      type: one(metadata.types, picks.type, usual.type),
      priority: one(metadata.priorities, picks.priority, usual.priority),
      milestone: one(metadata.milestones, picks.milestone),
      sprint: one(metadata.sprints, picks.sprint),
      labels: picks.labels.filter((id) => has(metadata.labels, id)),
      assignees: picks.assignees.filter((id) => has(metadata.assignees, id)),
      components: picks.components.filter((id) => has(metadata.components, id)),
      versions: picks.versions.filter((id) => has(metadata.versions, id)),
    };
  }
  async create(how: Creation = 'create') {
    const editor = this.editor();
    if (!editor || !this.ready() || this.saving() || !this.titled()) return;
    const start = how === 'start' ? this.start() : undefined;
    if (!editor.validate() || (start && !start.validate())) return;
    // The ticket gets the words that are in the form now.
    this.draft.cancel();
    this.saving.set(how);
    this.error.set('');
    this.notice.set('');
    try {
      await this.reading;
      const id = this.binding()?.id;
      if (!id || !this.metadata()) return;
      const issue = await request<Issue>('issue.create', {
        id,
        scope: this.scope(),
        title: this.summary().trim(),
        description: this.body(),
        ...this.fields(),
      });
      this.store.saved(issue);
      this.store.prefer(id, this.scope());
      const another = this.another && !start;
      const files = this.selected() === 'jira' ? this.files() : [];
      if (another) this.again(issue);
      else this.dialog().close('created');
      this.created.emit({
        issue,
        another,
        files,
        ...(start ? { start: { project: start.project(), rows: start.rows() } } : {}),
      });
    } catch (e) {
      this.error.set(failure(e));
      if (hasError(e, 'OUTCOME_UNKNOWN')) this.uncertain.set(true);
      // The tracker may offer something else by now.
      if (hasError(e, 'INVALID_INPUT')) void this.read(this.scope(), ++this.revision, 0);
    } finally {
      this.saving.set(undefined);
    }
  }
  private again(issue: Issue) {
    this.notice.set('Created ' + issue.key);
    this.forget();
    this.fill({ title: '', body: '' });
    this.files.set([]);
    // The form enables its fields again just after it was drawn.
    afterNextRender(
      () =>
        queueMicrotask(() =>
          this.dialog().element.querySelector<HTMLInputElement>('#summary')?.focus(),
        ),
      { injector: this.injector },
    );
  }
}
