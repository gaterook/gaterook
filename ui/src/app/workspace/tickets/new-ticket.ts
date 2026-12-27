import {
  Component,
  DestroyRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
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
import { GwModelPicker } from '../../pages/task/model-picker';
import { request } from '../client';
import { MOST_FILES, forMessage } from '../attachments';
import {
  MODEL_TTL_MS,
  modelAge,
  runModels,
  type Attachment,
  type ModelCatalog,
  type Project,
  type Selection,
} from '../model';
import { AgentMark, BusyButton, agentName, meantFor } from '../parts';
import {
  REQUEST_LIMIT,
  TicketDraft,
  type DraftChoice,
  type Proposal,
  type TicketRequest,
} from './ticket-draft';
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
  /** The files of that message. They go into a draft and to the ticket only with a press of the person. */
  readonly files: readonly Attachment[];
  /** The connected AI apps with their accounts. */
  readonly apps: readonly {
    readonly id: string;
    readonly label: string;
    readonly accountId: string;
  }[];
  /** The app that writes the ticket, unless the person picks another one. */
  readonly preferred: string;
  /** It begins at once with the words that are there already, unless files would go along. */
  readonly drafted?: boolean;
  /** Where the project in front takes its tickets from, as `tracker:scope`. */
  readonly sources: readonly string[];
  readonly setup?: StartSetup;
  /** Who starts to work on the ticket, and how. Without a connected app nobody can. */
  readonly worker?: { readonly agent: string; readonly model: string; readonly mode: string };
  /** The ticket before this one. The next of several begins the way that one did. */
  readonly like?: {
    readonly account: string;
    readonly scope: string;
    readonly fields: Picks;
    readonly manual: boolean;
  };
}
/** What the window sends off. It closes with the press, and the ticket system answers later. */
export interface SentTicket {
  readonly title: string;
  readonly files: readonly Attachment[];
  readonly start?: CreatedTicket['start'];
  /** The window for the next of several tickets. */
  readonly next?: TicketOrigin;
}
export interface CreatedTicket {
  readonly issue: Issue;
  /** The next one is being written already. */
  readonly another: boolean;
  /** What the person added. Jira gets the files, and so does an agent that starts on the ticket. */
  readonly files: readonly Attachment[];
  /** Where the work starts. */
  readonly start?: {
    readonly project: string;
    readonly rows: readonly Selection[];
    readonly agent: string;
    readonly model: string;
    readonly accountId: string;
  };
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
/** An app can read something of it, and not more than it takes. */
const readable = ({ text, files }: TicketRequest) =>
  text.length <= REQUEST_LIMIT && (!!text || forMessage(files).length > 0);

/**
 * Creates a ticket. The person describes it in a few words and adds files, and a connected AI app writes it, with one
 * question at most. The result opens in a form. The person can go there at once as well and write the ticket by hand,
 * or let the app do it from there. Only the buttons of the form create something.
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
    GwModelPicker,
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
  private readonly owner = inject(DestroyRef);

  readonly origin = input.required<TicketOrigin>();
  /** Model discovery can finish while the person is typing. Keep it separate from the initial text. */
  readonly catalogs = input<readonly (ModelCatalog & { id: string })[]>([]);
  readonly modelsLoading = input<(id: string) => boolean>(() => false);
  readonly needsModels = output<string>();
  readonly projects = input<readonly Project[]>([]);
  readonly folders = input<Readonly<Record<string, string>>>({});
  /** The project that the last work on a ticket of the same tracker project went to. */
  readonly usual = input<UsualProject>(() => '');
  /** The window has closed and waits for the answer. */
  readonly sent = output<SentTicket>();
  readonly created = output<CreatedTicket>();
  /** There is no ticket. The window has everything that was in it, for `reopen`. */
  readonly refused = output<string>();
  readonly settings = output<void>();
  readonly dismiss = output<void>();

  readonly dialog = viewChild.required(GwDialog);
  readonly editor = viewChild(TicketText);
  private readonly added = viewChild(TicketFiles);
  private readonly start = viewChild(TicketStart);

  /** The form is on screen. Until then the person tells an app what the ticket is about. */
  readonly form = linkedSignal(() => {
    const { apps, text, like } = this.origin();
    return !apps.length || !!like?.manual || text.trim().length > REQUEST_LIMIT;
  });
  /** A key that comes right after this change was meant for what was there before. */
  private readonly meant = meantFor(this.form);
  /** The person writes this ticket and the next ones by hand. */
  private manual = false;
  /** The request can be written before the ticket systems are here. Without any of them it leads nowhere. */
  protected readonly asks = computed(
    () => !this.form() && (!!this.binding() || !this.store.ready()),
  );
  readonly request = linkedSignal(() => this.origin().text.trim());
  protected readonly longRequest = computed(() => this.request().trim().length > REQUEST_LIMIT);
  protected readonly askable = computed(
    () => !!this.app() && readable({ text: this.request().trim(), files: this.files() }),
  );
  /** The request waits for files that were added right before. */
  private readonly held = signal(false);
  protected readonly working = computed(() => this.held() || this.draft.busy());

  readonly summary = signal('');
  readonly body = signal('');
  private readonly words = computed<Words>(() => ({ title: this.summary(), body: this.body() }));

  readonly draft = new TicketDraft();
  /** The run has its own app and full model catalog, independent of the ticket writer. */
  protected readonly runApp = linkedSignal(() => {
    const { apps, worker } = this.origin();
    return apps.find((app) => app.id === worker?.agent);
  });
  protected readonly runModel = linkedSignal(() => {
    const { worker } = this.origin();
    return worker && worker.agent === this.runApp()?.id ? worker.model : '';
  });
  protected readonly runCatalog = computed(() =>
    this.catalogs().find((a) => a.id === this.runApp()?.id),
  );
  protected readonly runOptions = computed(() => {
    const catalog = this.runCatalog();
    return catalog && modelAge(catalog) < MODEL_TTL_MS ? runModels(catalog) : [];
  });
  protected readonly agentName = agentName;
  /** What Create and start does, for its tooltip. */
  protected readonly starts = computed(() => {
    const app = this.runApp();
    if (!app || !this.runCatalog()) return 'Connect a coding app to start with it';
    return `Starts ${agentName(app.id)} · ${this.origin().worker?.mode} (⇧⌘↵)`;
  });
  readonly app = computed<TicketOrigin['apps'][number] | undefined>(() => {
    const { apps, preferred } = this.origin();
    const find = (id: string) => apps.find((app) => app.id === id);
    return find(this.store.drafter()?.agent ?? '') ?? find(preferred) ?? apps[0];
  });
  private modelsFor(agent: string) {
    const app = this.catalogs().find((a) => a.id === agent);
    return app && modelAge(app) < MODEL_TTL_MS ? (app.draftModels ?? []) : [];
  }
  protected readonly models = computed(() => this.modelsFor(this.app()?.id ?? ''));
  protected readonly model = computed(() => {
    const saved = this.store.drafter();
    const models = this.models();
    if (!saved || saved.agent !== this.app()?.id) return models[0];
    return models.find((m) => m.id === saved.model) ?? models[0];
  });
  private readonly choice = computed<DraftChoice>(
    () => {
      const agent = this.app()?.id ?? '';
      // Some apps have to open a session to list models. The runner checks a
      // remembered choice against that same live list even if Send comes first.
      const saved = this.store.drafter();
      const catalog = this.catalogs().find((a) => a.id === agent);
      const pending = !catalog?.models?.length || modelAge(catalog) >= MODEL_TTL_MS;
      const model = this.model()?.id ?? (pending && saved?.agent === agent ? saved.model : '');
      return model ? { agent, model } : { agent };
    },
    { equal: (a, b) => a.agent === b.agent && a.model === b.model },
  );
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
  /** What the last draft was written from. An answer goes with it. */
  private asked: TicketRequest = { text: '', files: [] };
  /** The app and model that have started early. */
  private early?: DraftChoice;

  /** The files that go to the app and to the ticket. Those of the message stand here until the form opens. */
  readonly files = linkedSignal<readonly Attachment[]>(() => {
    const { purpose, files } = this.origin();
    return purpose === 'attach' && !untracked(this.form) ? files : [];
  });
  /** The names of the files that the app cannot read, or not in one message with the others. */
  protected readonly unread = computed(() => {
    const read = forMessage(this.files());
    return this.files().flatMap((file) => (read.includes(file) ? [] : file.name));
  });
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
        if (this.saving() || (begun && this.binding()?.scopes.includes(this.scope()))) return;
        const { binding, scope } = this.first(bindings) ?? {};
        if (!binding) return;
        this.switchProvider(binding, scope);
        const { like } = this.origin();
        if (!begun && like?.account === binding.id && like.scope === scope) this.resume(like);
        if (!begun) this.begin();
        begun = true;
      });
    });
    effect(() => {
      const app = this.app();
      if (app) this.needsModels.emit(app.id);
    });
    effect(() => {
      const app = this.form() && this.origin().purpose !== 'link' && this.runApp();
      if (app && app.id !== this.app()?.id) this.needsModels.emit(app.id);
    });
    // An app takes seconds to start. That happens while the person writes something that it could work with.
    effect(() => {
      const choice = this.choice();
      const rough = this.form()
        ? !!this.body().trim() || this.summary().length >= ROUGH
        : this.askable();
      const proposal = this.proposal();
      if (this.draft.busy() || choice === this.early || !choice.agent || this.saving()) return;
      if (proposal ? !proposal.question : !rough) return;
      this.early = choice;
      this.draft.prepare(choice);
    });
    afterNextRender(() => {
      this.dialog().open();
      if (!this.store.ready()) void this.store.refresh();
    });
    this.owner.onDestroy(() => this.stop());
  }

  private begin() {
    // A draft can be faster than the ticket systems.
    if (this.proposal()) this.focus('#summary');
    else if (this.form()) this.fillIn();
    // A remembered app must not receive another app's message without a press.
    else if (
      this.origin().drafted &&
      this.app()?.id === this.origin().preferred &&
      !this.files().length
    )
      void this.ask();
  }
  /** Lets the app write the ticket from the words and the files. The form opens with the result. */
  async ask() {
    if (this.working() || !this.askable()) return;
    const choice = this.choice();
    this.early = choice;
    this.held.set(true);
    const added = (await this.added()?.settled()) ?? true;
    // The person has stopped it or closed the window.
    if (!this.held()) return;
    this.held.set(false);
    // A late preference cannot redirect the files to another app.
    if (!added || this.choice().agent !== choice.agent) return;
    this.fill(wordsOf(this.request()));
    this.write('', choice);
  }
  private stop() {
    this.held.set(false);
    this.draft.cancel();
    // The next words start the app again.
    this.early = undefined;
  }
  /** The button of the request sends or stops. A double click never does both. */
  protected press({ detail }: MouseEvent) {
    if (detail > 1) return;
    if (!this.working()) return void this.ask();
    this.stop();
    this.focus('#ticket-request');
  }
  /** The person goes on alone, with the same words and files. */
  async byHand() {
    this.stop();
    await this.added()?.settled();
    if (this.owner.destroyed) return;
    this.manual = true;
    this.fillIn();
  }
  private fillIn() {
    this.fill(wordsOf(this.request()));
    this.aim();
    this.openForm();
  }
  /** The files of the message stay with it from here on, until the person gives them to the ticket. */
  private openForm() {
    const { files: own } = this.origin();
    this.files.update((files) => files.filter(({ id }) => !own.some((file) => file.id === id)));
    this.form.set(true);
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
    if (!e.repeat && this.meant()) send();
  }
  /** Works from every field. The description keeps Enter for its lines. */
  protected shortcut(e: KeyboardEvent) {
    if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey) || e.altKey) return;
    if (!this.form()) {
      if (!e.shiftKey) this.key(e, () => void this.ask());
      return;
    }
    if (e.shiftKey && (!this.start() || !this.runCatalog())) return;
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

  protected pickRunApp(agent: string) {
    const app = this.origin().apps.find((a) => a.id === agent);
    if (app && !this.saving()) this.runApp.set(app);
  }
  protected pickRunModel(model: string) {
    const catalog = this.runCatalog();
    if (this.saving() || !catalog) return;
    if (model && (modelAge(catalog) >= MODEL_TTL_MS || !catalog.models?.includes(model))) return;
    this.runModel.set(model);
  }

  protected pickApp(agent: string) {
    if (this.working() || this.saving() || agent === this.app()?.id) return;
    if (!this.origin().apps.some((a) => a.id === agent)) return;
    this.store.preferDrafter({ agent, model: this.modelsFor(agent)[0]?.id ?? '' });
  }
  protected pickModel(model: string) {
    const app = this.app();
    if (!app || this.working() || this.saving() || !this.models().some((m) => m.id === model))
      return;
    this.store.preferDrafter({ agent: app.id, model });
  }
  /** What is in the form for the app. The title is left out where the description starts with it. */
  private readonly given = computed<TicketRequest>(() => {
    const title = this.summary().trim();
    const body = this.body().trim();
    const text = body.startsWith(title.replace(/…$/, ''))
      ? body || title
      : [title, body].filter(Boolean).join('\n\n');
    return { text, files: this.files() };
  });
  protected readonly tooLong = computed(() => this.given().text.length > REQUEST_LIMIT);
  protected readonly writable = computed(() => readable(this.given()));
  /** Lets the app write the ticket from what is in the form, or write it again with the answer to its question. */
  write(answer = '', choice = this.choice()) {
    const app = this.app();
    const question = answer ? this.proposal()?.question : undefined;
    if (!question) this.asked = this.given();
    if (!app || !readable(this.asked)) return;
    const before = this.words();
    this.early = choice;
    this.waits.set(false);
    void this.draft.write(choice, this.asked, question, answer).then((proposal) => {
      if (!proposal) return;
      this.proposal.set(proposal);
      this.answer.set('');
      // The answer to a question takes a session of its own.
      if (proposal.question) this.early = undefined;
      if (sameWords(this.words(), before)) this.apply();
      else this.waits.set(true);
      if (!this.form()) this.openForm();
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
    this.focus('#summary');
  }
  /** Nothing of the last draft stays, and its type does not either. */
  private forget() {
    this.proposal.set(undefined);
    this.own.set(undefined);
    this.filled.set(undefined);
    this.waits.set(false);
    this.answer.set('');
    if (!this.typed) this.pick({ type: this.kind(this.metadata()) });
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

  /** The next of several tickets goes to the same place, with the same people and labels. */
  private resume({ fields, manual }: NonNullable<TicketOrigin['like']>) {
    const metadata = this.metadata();
    [this.another, this.manual, this.typed] = [true, manual, !!fields.type];
    if (!metadata) return;
    // A type that an app has chosen was about the ticket before.
    this.fields.set({
      ...this.still(metadata, fields),
      ...(fields.type ? {} : { type: this.kind(metadata) }),
    });
  }
  /** The project in front decides first, then the place of the last new ticket. */
  private first(bindings: Binding[]) {
    const { like } = this.origin();
    const same =
      like && bindings.find((b) => b.id === like.account && b.scopes.includes(like.scope));
    if (same) return { binding: same, scope: like.scope };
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
    const app = this.runApp();
    const choice = app && { agent: app.id, accountId: app.accountId, model: this.runModel() };
    if (how === 'start' && (!start || !choice || !this.runCatalog())) return;
    if (!editor.validate() || (start && !start.validate())) return;
    // The ticket gets the words that are in the form now.
    this.draft.cancel();
    this.saving.set(how);
    this.error.set('');
    const [title, files, another] = [this.summary().trim(), this.files(), this.another && !start];
    const begin = start &&
      choice && { start: { project: start.project(), rows: start.rows(), ...choice } };
    // Nobody waits in front of the window while the ticket system works.
    this.dialog().close('sent');
    this.sent.emit({ title, files, ...begin, ...(another ? { next: this.next() } : {}) });
    try {
      await this.reading;
      const id = this.binding()?.id;
      if (!id || !this.metadata())
        throw new Error(this.error() || 'This project did not say what a ticket needs.');
      const issue = await request<Issue>('issue.create', {
        id,
        scope: this.scope(),
        title,
        description: this.body(),
        ...this.fields(),
      });
      this.store.saved(issue);
      this.store.prefer(id, this.scope());
      if (!this.owner.destroyed) this.created.emit({ issue, another, files, ...begin });
    } catch (e) {
      if (this.owner.destroyed) return;
      this.error.set(failure(e));
      if (hasError(e, 'OUTCOME_UNKNOWN')) this.uncertain.set(true);
      // The tracker may offer something else by now.
      if (hasError(e, 'INVALID_INPUT')) void this.read(this.scope(), ++this.revision, 0);
      this.saving.set(undefined);
      this.refused.emit(this.error());
    }
  }
  /** Shows the window again as the person has left it, with the reason why there is no ticket. */
  reopen() {
    this.dialog().openAfterRender();
  }
  /** The next of several tickets begins the way this one does. */
  private next(): TicketOrigin {
    const { origin, start } = this;
    const app = this.runApp();
    const place = start();
    const fields = { ...this.fields(), ...(this.typed ? {} : { type: '' }) };
    return {
      ...origin(),
      ...{ text: '', files: [], drafted: false },
      ...(place ? { setup: { project: place.project(), picked: true, rows: place.rows() } } : {}),
      ...(app
        ? { worker: { agent: app.id, model: this.runModel(), mode: origin().worker?.mode ?? '' } }
        : {}),
      like: {
        account: this.account(),
        scope: this.scope(),
        fields,
        manual: !this.app() || this.manual,
      },
    };
  }
}
