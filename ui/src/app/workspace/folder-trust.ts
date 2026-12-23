import { Component, Injectable, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { GwDialog } from '../kit/dialog';
import { GwIcon } from '../kit/icons';
import { request } from './client';
import { folderIcon, folderProblem, pickFolder, type Folder } from './folders';
import { BusyButton } from './parts';

/** What the person decides about a folder. */
export interface KnownFolder extends Folder {
  /** Where the folder is, for the person alone. The desktop names folders by their identifiers. */
  readonly place: string;
  /** Whether the agents of every task and chat can reach it. Nobody was asked yet without a value. */
  readonly trusted?: boolean;
  /** The names of the projects with this folder. */
  readonly projects: readonly string[];
}

const lookUp = async (id: string) =>
  (await request<readonly KnownFolder[]>('repository.folders', { ids: [id] }))[0];

/** Asks whether the person trusts a folder. One window serves every place that takes folders. */
@Injectable({ providedIn: 'root' })
export class FolderTrust {
  readonly question = signal<KnownFolder | undefined>(undefined);
  private answer?: (trusted?: boolean) => void;

  /** Asks when a folder is chosen for the first time, while `open` says that somebody still wants it. */
  async settle(id: string, open: () => boolean) {
    const folder = await lookUp(id);
    if (folder.trusted === undefined && open()) await this.ask(folder);
  }
  /** Asks and returns the folder with the answer. Closing the window is an answer too: the folder is not taken. */
  async ask(folder: KnownFolder): Promise<KnownFolder> {
    this.end();
    const trusted = await new Promise<boolean | undefined>((resolve) => {
      this.answer = resolve;
      this.question.set(folder);
    });
    if (trusted === undefined) throw Object.assign(Error('Cancelled.'), { code: 'CANCELLED' });
    return { ...folder, trusted };
  }
  end(trusted?: boolean) {
    this.question.set(undefined);
    this.answer?.(trusted);
    this.answer = undefined;
  }
}

const problems: Readonly<Record<string, string>> = {
  DENIED:
    'This folder holds private data of your account or your apps. Agents can use it only where you add it.',
  STALE:
    'This folder was moved or its repository was replaced. Close this window and choose it again.',
  LIMIT: 'You trust 100 folders already. Turn one off in Settings → Folders first.',
};

/** The window that asks about a folder. It opens above the window that takes the folder. */
@Component({
  selector: 'gw-folder-trust',
  imports: [GwDialog, GwIcon],
  templateUrl: './folder-trust.html',
})
export class FolderTrustDialog {
  private readonly trust = inject(FolderTrust);
  private readonly dialog = viewChild.required(GwDialog);
  protected readonly folderIcon = folderIcon;
  protected readonly folder = this.trust.question;
  protected readonly busy = signal(false);
  protected readonly error = signal('');

  constructor() {
    effect(() => {
      if (this.folder()) untracked(() => this.dialog().openAfterRender());
    });
  }
  protected async answer(trusted: boolean, event: MouseEvent) {
    const folder = this.folder();
    // The second click of a double click still belongs to what opened the window.
    if (!folder || this.busy() || event.detail > 1) return;
    // Only the click itself can trust a folder. Nothing may come before this call.
    const saved = request('repository.trust', { id: folder.id, trusted });
    this.busy.set(true);
    this.error.set('');
    try {
      await saved;
      if (folder === this.folder()) this.dialog().close(trusted ? 'trusted' : 'added');
      // The person closed the window in the meantime, which means no.
      else if (trusted) await request('repository.trust', { id: folder.id, trusted: false });
    } catch (e) {
      const { code = '', message } = e as Error & { code?: string };
      if (folder === this.folder()) this.error.set(problems[code] ?? message);
    } finally {
      this.busy.set(false);
    }
  }
  protected close() {
    this.dialog().close();
  }
  protected closed(answer: string) {
    this.error.set('');
    this.trust.end(answer ? answer === 'trusted' : undefined);
  }
}

/** The folders of all projects and the trusted ones, with a switch for each. */
@Component({
  selector: 'gw-folder-settings',
  host: { '[style.display]': '"contents"' },
  imports: [BusyButton, GwIcon],
  templateUrl: './folder-settings.html',
})
export class FolderSettings {
  private readonly trust = inject(FolderTrust);
  protected readonly folderIcon = folderIcon;
  protected readonly rows = signal<readonly KnownFolder[] | undefined>(undefined);
  protected readonly busy = signal(false);
  protected readonly adding = signal(false);
  protected readonly error = signal('');

  constructor() {
    void this.attempt(async () => {
      this.rows.set(await request<readonly KnownFolder[]>('repository.folders'));
    });
  }
  protected used({ projects }: KnownFolder) {
    return projects.length ? 'In ' + projects.join(', ') : 'Not in a project';
  }
  protected add() {
    return this.attempt(async () => {
      this.adding.set(true);
      const [{ id }] = await pickFolder().finally(() => this.adding.set(false));
      const folder = await lookUp(id);
      this.put(folder.trusted ? folder : await this.trust.ask(folder));
    });
  }
  protected toggle(folder: KnownFolder, control: HTMLInputElement) {
    // The switch shows what counts. The window can still be closed without an answer.
    control.checked = !!folder.trusted;
    return this.attempt(async () => {
      if (!folder.trusted) return this.put(await this.trust.ask(folder));
      await request('repository.trust', { id: folder.id, trusted: false });
      this.put({ ...folder, trusted: false });
    });
  }
  /** A folder that is no longer trusted stays in the list, so that a slip can be taken back. */
  private put(folder: KnownFolder) {
    this.rows.update((rows = []) =>
      rows.some(({ id }) => id === folder.id)
        ? rows.map((row) => (row.id === folder.id ? folder : row))
        : [...rows, folder].sort((a, b) => a.name.localeCompare(b.name)),
    );
  }
  private async attempt(change: () => Promise<void>) {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    try {
      await change();
    } catch (e) {
      this.error.set(folderProblem(e));
    } finally {
      this.busy.set(false);
    }
  }
}
