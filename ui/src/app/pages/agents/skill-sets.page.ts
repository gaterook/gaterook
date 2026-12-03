import { ChangeDetectionStrategy, Component, ElementRef, inject, resource, signal, viewChild } from '@angular/core';
import { RouterLink } from '@angular/router';
import { isApiError } from '../../core/api/api-error';
import { DevelopmentApi, SkillSet } from '../../core/api/development.api';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { problem } from '../tasks/trackers.data';

@Component({
  selector: 'gw-skill-sets-page',
  imports: [GwIcon, GwDialog, GwDialogClose, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-page' },
  styles: [':host { overflow-wrap: anywhere; }'],
  templateUrl: './skill-sets.page.html',
})
export class SkillSetsPage {
  private readonly api = inject(DevelopmentApi);
  private readonly toasts = inject(ToastService);
  protected readonly sets = resource({ loader: () => this.api.skillSets() });
  protected readonly name = signal('');
  protected readonly files = signal<readonly File[]>([]);
  protected readonly error = signal('');
  protected readonly busy = signal(false);
  protected readonly removing = signal<SkillSet | null>(null);
  private readonly removeDialog = viewChild.required(GwDialog);
  private readonly listHeading = viewChild<ElementRef<HTMLElement>>('listHeading');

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
      if (!this.name().trim()) {
        const folderName = selected[0].webkitRelativePath.split('/')[0].normalize('NFC');
        this.name.set(Array.from(folderName).slice(0, 48).join(''));
      }
    }
    input.value = '';
  }

  protected async connect(event: Event): Promise<void> {
    event.preventDefault();
    if (this.busy() || this.sets.isLoading() || !this.files().length || !this.name().trim()) return;
    const name = this.name().trim().normalize('NFC');
    if (Array.from(name).length > 48 || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(name)) {
      this.error.set('Use a single line of up to 48 characters without control or formatting characters.');
      return;
    }
    this.busy.set(true);
    this.error.set('');
    try {
      // Only the selected skill documents leave the picker. Paths are relative to the chosen folder.
      const files = await Promise.all(this.files().map(async file => ({
        path: file.webkitRelativePath.split('/').slice(1).join('/') || file.name,
        content: await file.text(),
      })));
      const set = await this.api.connectSkillSet(name, files);
      this.name.set('');
      this.files.set([]);
      this.sets.reload();
      this.listHeading()?.nativeElement.focus();
      this.toasts.show({ title: `${set.name} connected`, body: 'Its skills are available to task agents.' });
    } catch (err) {
      this.error.set(isApiError(err) ? err.detail : 'Could not import these skills. Check the files and try again.');
    } finally {
      this.busy.set(false);
    }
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
      this.toasts.show({ title: `${set.name} disconnected`, body: 'You can connect the folder again at any time.' });
    } catch (err) {
      const p = problem(err, 'The skill set could not be disconnected');
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
    } finally {
      this.busy.set(false);
    }
  }
}
