import { Injectable, inject } from '@angular/core';
import { ToastService } from '../../kit/toast.service';
import type { DraftAttachment } from './draft-attachments';

const MAX_PENDING_ISSUES = 3;

/** Keeps local grants and image previews in memory for the most recently visited unstarted issues. */
@Injectable({ providedIn: 'root' })
export class TaskStartAttachments {
  private readonly pending = new Map<string, { key: string; files: readonly DraftAttachment[] }>();
  private readonly toasts = inject(ToastService);

  set(connection: string, key: string, files: readonly DraftAttachment[]): void {
    const id = JSON.stringify([connection, key]);
    this.pending.delete(id);
    if (!files.length) return;
    if (this.pending.size === MAX_PENDING_ISSUES) {
      const oldest = this.pending.entries().next().value!;
      this.pending.delete(oldest[0]);
      this.toasts.show({ tone: 'warning', title: `Choose the files for ${oldest[1].key} again before starting`,
        body: `GateRook keeps file drafts for the ${MAX_PENDING_ISSUES} most recent unstarted tasks in this window.` });
    }
    this.pending.set(id, { key, files });
  }

  /** A review may close while the person fixes its project settings. Keep a newer handoff if one is already waiting. */
  restore(connection: string, key: string, files: readonly DraftAttachment[]): void {
    if (files.length && !this.pending.has(JSON.stringify([connection, key]))) this.set(connection, key, files);
  }

  take(connection: string, key: string): readonly DraftAttachment[] {
    const id = JSON.stringify([connection, key]);
    const draft = this.pending.get(id);
    this.pending.delete(id);
    return draft?.files ?? [];
  }
}
