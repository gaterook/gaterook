import { Injectable, signal } from '@angular/core';
import type { Run } from '../model';

/** The part of a run that somebody comes for: its question, its changes, or its next step. */
export type Part = 'question' | 'changes' | 'step';

/** Where a press in a list leads inside the page of a run. The link opens the page, and the workspace the part. */
@Injectable({ providedIn: 'root' })
export class Arrival {
  readonly to = signal<{ readonly run: Pick<Run, 'id' | 'ticket'>; readonly part: Part } | undefined>(
    undefined,
  );
}
