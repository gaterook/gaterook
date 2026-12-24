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
import type { Project, Selection } from '../model';
import { AgentMark, BusyButton } from '../parts';
import { REQUEST_LIMIT, TicketDraft, type Proposal } from './ticket-draft';
import { described, noPicks, type Metadata, type Picks } from './ticket-edit';
import { TicketFields } from './ticket-fields';
import { ticketIcons } from './ticket-icons';
import { TicketStart, type StartSetup } from './ticket-start';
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
   * What happens with the ticket once it exists: it opens, it can be the first of several, it goes to the
   * message that is being written, work on it starts at once, or it is linked to the chat on screen.
   */
  readonly purpose: 'open' | 'repeat' | 'attach' | 'start' | 'link';
  /** What the person already wrote about it. */
  readonly text: string;
  /** The names of the files of that message. They never go to a tracker or into a draft. */
  readonly files: readonly string[];
  /** The connected AI apps with their accounts. */
  readonly apps: readonly { readonly id: string; readonly label: string }[];
  /** The app of the message box. */
  readonly preferred: string;
  /** Where the project in front takes its tickets from, as `tracker:scope`. */
  readonly sources: readonly string[];
  readonly setup?: StartSetup;
}
export interface CreatedTicket {
  readonly issue: Issue;
  /** The window stays open for the next one. */
  readonly another: boolean;
  /** Where the work starts. */
  readonly start?: { readonly project: string; readonly rows: readonly Selection[] };
}
type Step = 'compose' | 'prepare' | 'ask' | 'form';

/**
 * Creates a ticket. A connected AI app can write it from a few words, with one question at most. The person reads
 * and edits the result in the same form as a ticket written by hand, and only that form creates it.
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
  readonly simulated = input(false);
  readonly created = output<CreatedTicket>();
  readonly settings = output<void>();
  readonly dismiss = output<void>();

  readonly dialog = viewChild.required(GwDialog);
  readonly editor = viewChild(TicketText);
  private readonly start = viewChild(TicketStart);

  readonly step = signal<Step | undefined>(undefined);
  protected readonly requestLimit = REQUEST_LIMIT;
  readonly request = signal('');
  readonly answer = signal('');
  readonly draft = new TicketDraft();
  /** The draft on screen, or the one that its question belongs to. */
  readonly proposal = signal<Proposal | undefined>(undefined);
  private readonly picked = signal('');
  readonly app = computed(() => {
    const { apps, preferred } = this.origin();
    const find = (id: string) => apps.find((app) => app.id === id);
    return find(this.picked()) ?? find(preferred) ?? apps[0];
  });
  protected readonly head = computed(() => {
    const app = this.app()?.label;
    switch (this.step()) {
      case 'compose':
        return {
          icon: 'sparkles',
          title: 'New ticket',
          text: 'Prepare a draft with AI or fill in the ticket yourself.',
        };
      case 'prepare':
      case 'ask':
        return {
          title:
            this.step() === 'ask'
              ? 'One question before review'
              : this.draft.failed()
                ? 'Ticket not drafted'
                : 'Preparing ticket',
          text: [app, this.tracker(), this.place()].join(' · '),
        };
    }
    return this.proposal()
      ? { title: 'Review ticket', text: 'Drafted by ' + app }
      : {
          icon: 'ticket-plus',
          title: 'New ticket',
          text: 'Fill in the details before creating the ticket.',
        };
  });

  readonly selected = signal<Provider>('jira');
  /** The account that the ticket goes to. */
  private readonly account = signal('');
  readonly binding = computed(() => this.store.bindings().find((b) => b.id === this.account()));
  protected readonly tracker = computed(() => systemName(this.selected()));
  readonly scope = signal('');
  protected readonly place = computed(
    () => this.binding()?.scopeNames?.[this.scope()] ?? this.scope(),
  );
  readonly error = signal('');
  readonly notice = signal('');
  readonly loading = signal(false);
  readonly saving = signal(false);
  readonly uncertain = signal(false);
  readonly metadata = signal<Metadata | undefined>(undefined);
  readonly fields = signal(noPicks());
  /** What the choice of a work project depends on. Typing a title does not change it. */
  protected readonly subject = signal<Pick<Issue, 'source' | 'scope' | 'key' | 'title'>>({
    source: 'jira',
    scope: '',
    key: '',
    title: '',
  });
  private revision = 0;
  summary = '';
  body = '';
  /** The description as it was filled in. A person's own text stays as it is when the tracker changes. */
  private filled = '';
  another = false;

  constructor() {
    effect(() => {
      const bindings = this.store.bindings();
      untracked(() => {
        if (this.step() && this.binding()?.scopes.includes(this.scope())) return;
        const { binding, scope } = this.first(bindings) ?? {};
        if (!binding) return;
        this.switchProvider(binding, scope);
        if (!this.step()) this.begin();
      });
    });
    afterNextRender(() => {
      this.dialog().open();
      if (!this.store.ready()) void this.store.refresh();
    });
    inject(DestroyRef).onDestroy(() => this.draft.cancel());
  }

  /** Words that already exist go straight to the app of the message box, and to no other one. */
  private begin() {
    const { text, apps, preferred } = this.origin();
    this.request.set(text.trim());
    const chosen = apps.some((app) => app.id === preferred);
    if (!apps.length || (this.request() && !chosen) || this.request().length > REQUEST_LIMIT)
      this.review();
    else if (this.request()) this.prepare();
    else {
      this.show('compose');
      this.draft.prepare(this.app()!.id);
    }
  }
  private show(step: Step) {
    this.step.set(step);
    afterNextRender(
      () => {
        const { element } = this.dialog();
        if (!element.open) return;
        element.querySelector<HTMLElement>('[autofocus]')?.focus({ preventScroll: true });
        const body = element.querySelector('.gw-dialog__body');
        if (body) body.scrollTop = 0;
      },
      { injector: this.injector },
    );
  }
  /** Points at a field that has nothing to read in it. */
  private filledIn(id: string, value: string) {
    if (value.trim()) return true;
    const field = this.dialog().element.querySelector<HTMLInputElement | HTMLTextAreaElement>(id);
    if (field) {
      field.value = '';
      field.focus();
      field.reportValidity();
    }
    return false;
  }

  protected pickApp(id: string) {
    this.picked.set(id);
    this.draft.prepare(id);
  }
  protected suggest(option: string) {
    this.answer.set(option);
    this.dialog().element.querySelector<HTMLElement>('#ticket-answer')?.focus();
  }
  /** The keys that send a text. A held key and an unfinished word do not. */
  protected key(e: Event, send: () => void) {
    if (!(e instanceof KeyboardEvent) || e.isComposing) return;
    e.preventDefault();
    if (!e.repeat) send();
  }
  readonly compose = () => {
    if (this.filledIn('#ticket-request', this.request())) this.prepare();
  };
  readonly reply = () => {
    if (this.filledIn('#ticket-answer', this.answer())) this.prepare();
  };
  /** Lets the app write the ticket, or write it again with the answer to its question. */
  prepare() {
    const app = this.app();
    if (!app) return;
    this.show('prepare');
    const question = this.proposal()?.question;
    const answer = question ? this.answer().trim() : '';
    void this.draft.write(app.id, this.request().trim(), question, answer).then((proposal) => {
      if (!proposal) return;
      this.proposal.set(proposal);
      if (proposal.question) {
        this.answer.set('');
        this.show('ask');
        this.draft.prepare(app.id);
      } else this.review(proposal);
    });
  }
  /** The form with a draft, or with the person's own words. */
  review(proposal?: Proposal) {
    this.draft.cancel();
    this.proposal.set(proposal);
    const request = this.request().trim();
    this.summary = proposal?.title ?? request.split('\n')[0].trim().slice(0, 255);
    this.filled = this.body = proposal
      ? this.proposed(proposal)
      : [request, this.answer().trim()].filter(Boolean).join('\n\n');
    this.pick({ type: this.kind(this.metadata()) });
    this.aim();
    this.show('form');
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
    this.subject.set({ source: this.selected(), scope, key: scope, title: this.summary });
  }

  /** The project in front decides first, then the account for new tickets. */
  private first(bindings: Binding[]) {
    const usual = this.store.usual();
    const options = usual ? [usual, ...bindings.filter((b) => b !== usual)] : bindings;
    for (const binding of options) {
      const scope = binding.scopes.find((s) =>
        this.origin().sources.includes(binding.provider + ':' + s),
      );
      if (scope) return { binding, scope };
    }
    return options.length ? { binding: options[0], scope: options[0].scopes[0] } : undefined;
  }
  switchProvider(binding: Binding, scope = binding.scopes[0]) {
    this.selected.set(binding.provider);
    this.account.set(binding.id);
    this.editor()?.screenshots.set(0);
    this.editor()?.unlink();
    const proposal = this.proposal();
    if (proposal && this.step() === 'form' && this.body === this.filled)
      this.filled = this.body = this.proposed(proposal);
    void this.destination(scope);
  }
  pick(change: Partial<Picks>) {
    this.fields.update((fields) => ({ ...fields, ...change }));
  }
  async destination(scope: string) {
    this.scope.set(scope);
    this.aim();
    const rev = ++this.revision;
    this.loading.set(true);
    this.error.set('');
    this.metadata.set(undefined);
    this.fields.set(noPicks());
    try {
      const meta = await request<Metadata>('issue.fields', { id: this.binding()?.id, scope });
      if (rev !== this.revision) return;
      this.pick({
        type: this.kind(meta),
        priority: meta.priorities?.find((t) => t.name === 'Medium')?.id ?? '',
      });
      this.metadata.set(meta);
    } catch (e) {
      if (rev === this.revision) this.error.set(failure(e));
    } finally {
      if (rev === this.revision) this.loading.set(false);
    }
  }
  async create() {
    const editor = this.editor();
    if (!editor || !this.metadata() || this.saving() || this.uncertain()) return;
    if (!this.filledIn('#summary', this.summary)) {
      this.summary = '';
      return;
    }
    const start = this.start();
    if (!editor.validate() || (start && !start.validate())) return;
    this.saving.set(true);
    this.error.set('');
    this.notice.set('');
    try {
      const issue = await request<Issue>('issue.create', {
        id: this.binding()?.id,
        scope: this.scope(),
        title: this.summary.trim(),
        description: this.body,
        ...this.fields(),
        ...(editor.pictures() ? { preview: { screenshots: editor.screenshots() } } : {}),
      });
      this.store.saved(issue);
      const another = this.another;
      if (another) {
        this.notice.set('Created ' + issue.key);
        this.summary = '';
        this.filled = this.body = '';
        editor.screenshots.set(0);
        // The form enables its fields again just after it was drawn.
        afterNextRender(
          () =>
            queueMicrotask(() =>
              this.dialog().element.querySelector<HTMLInputElement>('#summary')?.focus(),
            ),
          { injector: this.injector },
        );
      } else this.dialog().close('created');
      this.created.emit({
        issue,
        another,
        ...(start ? { start: { project: start.project(), rows: start.rows() } } : {}),
      });
    } catch (e) {
      this.error.set(failure(e));
      if (hasError(e, 'OUTCOME_UNKNOWN')) this.uncertain.set(true);
    } finally {
      this.saving.set(false);
    }
  }
}
