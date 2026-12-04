import { ChangeDetectionStrategy, Component, computed, ElementRef, inject, linkedSignal, resource, signal, viewChild } from '@angular/core';
import { RouterLink } from '@angular/router';
import { isApiError } from '../../core/api/api-error';
import { DevelopmentApi, SkillSet } from '../../core/api/development.api';
import { GwDialog, GwDialogClose, GwDialogOpen } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { problem } from '../tasks/trackers.data';
import { matchingSkills, SKILLS_PER_PAGE } from './skill-search';

@Component({
  selector: 'gw-skill-sets-page',
  imports: [GwIcon, GwDialog, GwDialogClose, GwDialogOpen, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-page gw-wrap-anywhere' },
  templateUrl: './skill-sets.page.html',
})
export class SkillSetsPage {
  private readonly api = inject(DevelopmentApi);
  private readonly toasts = inject(ToastService);
  protected readonly sets = resource({ loader: () => this.api.skillSets() });
  protected readonly query = signal('');
  private readonly limits = linkedSignal({ source: this.query, computation: () => new Map<string, number>() });
  private readonly disclosures = linkedSignal({ source: this.query, computation: () => new Map<string, boolean>() });
  protected readonly groups = computed(() => {
    if (!this.sets.hasValue()) return [];
    return this.sets.value().map(set => {
      const matches = matchingSkills(set.skills, this.query());
      const limit = this.limits().get(set.id) ?? SKILLS_PER_PAGE;
      return { set, visible: matches.slice(0, limit), count: matches.length };
    }).filter(group => group.count || !this.query().trim());
  });
  protected readonly source = signal<'github' | 'folder'>('github');
  protected readonly url = signal('');
  protected readonly name = signal('');
  protected readonly files = signal<readonly File[]>([]);
  protected readonly error = signal('');
  protected readonly busy = signal(false);
  protected readonly removing = signal<SkillSet | null>(null);
  private readonly addDialog = viewChild.required<GwDialog>('addDialog');
  private readonly removeDialog = viewChild.required<GwDialog>('removeDialog');
  private readonly listHeading = viewChild<ElementRef<HTMLElement>>('listHeading');
  private suggestedName = '';
  protected readonly canConnect = computed(() => !this.busy() && !this.sets.isLoading() && !!this.name().trim()
    && (this.source() === 'github' ? !!this.url().trim() : this.files().length > 0));

  protected showMore(id: string): void {
    this.limits.update(limits => new Map(limits).set(id, (limits.get(id) ?? SKILLS_PER_PAGE) + SKILLS_PER_PAGE));
  }

  protected isExpanded(set: SkillSet): boolean {
    return this.disclosures().get(set.id) ?? (set.bundled || !!this.query().trim());
  }

  protected toggleSet(set: SkillSet, open: boolean): void {
    if (this.isExpanded(set) !== open) this.disclosures.update(values => new Map(values).set(set.id, open));
  }

  protected changeSource(source: 'github' | 'folder'): void {
    this.source.set(source);
    this.error.set('');
    this.suggestName();
  }

  protected resetForm(): void {
    this.source.set('github');
    this.url.set('');
    this.name.set('');
    this.files.set([]);
    this.error.set('');
    this.suggestedName = '';
  }

  protected changeUrl(value: string): void {
    this.url.set(value);
    this.error.set('');
    this.suggestName();
  }

  private suggestName(): void {
    let suggestion = this.files()[0]?.webkitRelativePath.split('/')[0] ?? '';
    if (this.source() === 'github') {
      suggestion = '';
      try {
        const url = new URL(this.url().trim());
        if (url.origin === 'https://github.com') suggestion = url.pathname.split('/')[2]?.replace(/\.git$/, '') ?? '';
      } catch { /* A partial URL has no suggested name yet. */ }
    }
    const next = Array.from(suggestion.normalize('NFC')).slice(0, 48).join('');
    if (!this.name().trim() || this.name() === this.suggestedName) this.name.set(next);
    this.suggestedName = next;
  }

  protected choose(input: HTMLInputElement): void {
    this.files.set([]);
    this.error.set('');
    const selected = Array.from(input.files ?? []).filter(file => file.name === 'SKILL.md');
    if (!selected.length) {
      this.error.set('Choose a folder containing SKILL.md files.');
    } else if (selected.length > 64 || selected.some(file => file.size > 16 * 1024)
      || selected.reduce((sum, file) => sum + file.size, 0) > 512 * 1024) {
      this.error.set('Choose up to 64 skill files, each up to 16 KiB and up to 512 KiB in total.');
    } else {
      this.files.set(selected);
      this.suggestName();
    }
    input.value = '';
  }

  protected async connect(event: Event): Promise<void> {
    event.preventDefault();
    if (!this.addDialog().isOpen() || !this.canConnect()) return;
    const url = this.url().trim();
    if (this.source() === 'github' && !/^https:\/\/github\.com\/[^?#\\\s]+$/i.test(url)) {
      this.error.set('Enter a public github.com link without credentials, query parameters or a fragment.');
      return;
    }
    const name = this.name().trim().normalize('NFC');
    if (Array.from(name).length > 48 || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(name)) {
      this.error.set('Use a single line of up to 48 characters without control or formatting characters.');
      return;
    }
    this.busy.set(true);
    this.error.set('');
    try {
      const set = this.source() === 'github'
        ? await this.api.connectGithubSkillSet(name, url)
        : await this.importFolder(name);
      this.addDialog().close();
      this.sets.reload();
      this.toasts.show({ title: `${set.name} connected`, body: 'Its skills are available to task agents.' });
    } catch (err) {
      this.error.set(isApiError(err) ? err.detail : 'Could not import these skills. Check the source and try again.');
    } finally {
      this.busy.set(false);
    }
  }

  private async importFolder(name: string): Promise<SkillSet> {
    // Only the selected skill documents leave the picker. Paths are relative to the chosen folder.
    const files = await Promise.all(this.files().map(async file => ({
      path: file.webkitRelativePath.split('/').slice(1).join('/') || file.name,
      content: await file.text(),
    })));
    return this.api.connectSkillSet(name, files);
  }

  protected reviewDisconnect(set: SkillSet, opener: HTMLElement): void {
    if (set.bundled || this.busy()) return;
    this.removing.set(set);
    this.removeDialog().openAfterRender(opener);
  }

  protected async disconnect(): Promise<void> {
    const set = this.removing();
    if (!set || this.busy()) return;
    this.busy.set(true);
    try {
      await this.api.disconnectSkillSet(set.id);
      this.removeDialog().close();
      this.sets.reload();
      this.listHeading()?.nativeElement.focus();
      this.toasts.show({ title: `${set.name} disconnected`, body: 'You can connect the set again at any time.' });
    } catch (err) {
      const p = problem(err, 'The skill set could not be disconnected');
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
    } finally {
      this.busy.set(false);
    }
  }
}
