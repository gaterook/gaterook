import { DatePipe } from '@angular/common';
import { Component, computed, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { GwIcon } from '../kit/icons';
import { request } from './client';
import { type Provider, providers } from './tickets/tickets-store';
import { type Migration, type TransferSection } from './model';

interface ImportedTracker {
  id: string;
  host: string;
  provider: Provider;
  account: string;
  reason: 'verify' | 'sign_in' | 'review' | 'linked';
}
interface ArchivedRun {
  id: string;
  agent: string;
  state: string;
  createdAt: number;
  events: number;
  transcriptIssue?: 'HISTORY_INTEGRITY' | 'HISTORY_SEQUENCE' | '';
}
interface ArchiveEntry {
  kind: string;
  text: string;
}
interface Page<T> {
  rows: T[];
  more: boolean;
}
type Scope = TransferSection | 'all';
type Action = 'inspect' | 'transfer' | 'archive' | 'items' | 'trackers' | 'verify';
const sections = [
  { id: 'services', name: 'GRAI services' },
  { id: 'trackers', name: 'Ticket systems' },
  { id: 'history', name: 'History and settings' },
] as const;

@Component({
  selector: 'gw-upgrade',
  templateUrl: './upgrade.html',
  imports: [DatePipe, FormsModule, GwIcon],
})
export class WorkspaceUpgrade {
  readonly source = input.required<Migration>();
  readonly transferred = output<void>();
  readonly trackerLinked = output<void>();
  readonly trackers = signal<ImportedTracker[]>([]);
  readonly tracker = signal<ImportedTracker | undefined>(undefined);
  readonly scopes = signal('');
  readonly sections = sections;
  readonly preview = signal<Migration | undefined>(undefined);
  readonly report = computed(() => this.preview()?.imported ?? this.source().imported);
  readonly scope = signal<Scope | ''>('');
  readonly pending = signal<Action | ''>('');
  readonly error = signal('');
  readonly archive = signal<Page<ArchivedRun> | undefined>(undefined);
  readonly selected = signal<ArchivedRun | undefined>(undefined);
  readonly items = signal<Page<ArchiveEntry> | undefined>(undefined);
  readonly cursor = signal(0);
  readonly offset = signal(0);
  private readonly cursors: number[] = [];
  private readonly offsets: number[] = [];
  previousCursor() {
    return this.cursors.at(-1) ?? 0;
  }
  previousOffset() {
    return this.offsets.at(-1) ?? 0;
  }
  readonly sourceMessage = computed(() => {
    switch (this.preview()?.code) {
      case 'NONE':
        return 'The GateRook 2 database was not found.';
      case 'SOURCE_BUSY':
        return 'Close GateRook 2 and inspect the source again.';
      case 'UNSUPPORTED_SCHEMA':
        return 'This version of the GateRook 2 database is unsupported.';
      case 'TRUST_FAILED':
        return 'The source could not be verified. Check ownership and file permissions.';
      default:
        return 'The source is unavailable. Inspect the database again before transferring.';
    }
  });

  private async execute(action: Action, fn: () => Promise<void>) {
    if (this.pending()) return;
    this.pending.set(action);
    this.error.set('');
    try {
      await fn();
    } catch (error) {
      if (
        action === 'transfer' &&
        error instanceof Error &&
        'code' in error &&
        error.code === 'UNAVAILABLE'
      ) {
        this.error.set(
          'This build cannot run the verified transfer. Check the signed transition reader and destination importer.',
        );
      } else {
        this.error.set(error instanceof Error ? error.message : 'Unavailable. Try again.');
      }
    } finally {
      this.pending.set('');
    }
  }
  ngOnInit() {
    if (this.report()?.trackers?.inventory) void this.loadTrackers();
  }
  provider(item: ImportedTracker) {
    return providers.find((p) => p.id === item.provider);
  }
  trackerLabel(item: ImportedTracker) {
    if (item.reason === 'linked') return 'Connected';
    if (item.reason === 'sign_in') return 'Sign in required';
    return this.verifiable(item) ? 'Verify account' : 'Review required';
  }
  verifiable(item: ImportedTracker) {
    return item.reason === 'verify' && !!item.host && !!item.account && !!this.provider(item);
  }
  chooseTracker(item?: ImportedTracker) {
    this.tracker.set(
      item && this.trackers().includes(item) && this.verifiable(item) ? item : undefined,
    );
    this.scopes.set('');
  }
  private async readTrackers() {
    this.chooseTracker();
    this.trackers.set([]);
    if (this.report()?.trackers?.inventory) {
      this.trackers.set(await request<ImportedTracker[]>('migration.trackers'));
    }
  }
  loadTrackers() {
    return this.execute('trackers', () => this.readTrackers());
  }
  verifyTracker() {
    const item = this.tracker();
    const scope = this.scopes().trim();
    if (!item || !this.trackers().includes(item) || !this.verifiable(item) || !scope) return;
    return this.execute('verify', async () => {
      const linked = await request<boolean>('migration.verify', { id: item.id, scope });
      if (linked !== true) throw new Error('Check the connection before trying again.');
      this.trackerLinked.emit();
      await this.readTrackers();
    });
  }
  inspect() {
    return this.execute('inspect', async () => {
      this.preview.set(undefined);
      this.scope.set('');
      this.preview.set(await request<Migration>('migration.inspect'));
      await this.readTrackers();
    });
  }
  transfer() {
    const scope = this.scope();
    if (!scope || this.preview()?.code !== 'EXPORTER_REQUIRED' || !this.source().present) return;
    return this.execute('transfer', async () => {
      this.preview.set(undefined);
      this.scope.set('');
      this.closeArchive();
      const result = await request<Migration>('migration.transfer', { scope });
      this.preview.set(result);
      this.transferred.emit();
      await this.readTrackers();
    });
  }
  openArchive(cursor = 0) {
    return this.execute('archive', async () => {
      const page = await request<Page<ArchivedRun>>('migration.archive', { cursor });
      this.closeRun();
      this.archive.set(page);
      if (cursor > this.cursor()) this.cursors.push(this.cursor());
      else this.cursors.pop();
      this.cursor.set(cursor);
    });
  }
  openRun(row: ArchivedRun, cursor = 0) {
    if (!this.archive()?.rows.includes(row)) return;
    return this.execute('items', async () => {
      if (row.transcriptIssue) {
        this.closeRun();
        this.selected.set(row);
        return;
      }
      const page = await request<Page<ArchiveEntry>>('migration.items', { id: row.id, cursor });
      this.items.set(page);
      this.selected.set(row);
      if (cursor > this.offset()) this.offsets.push(this.offset());
      else this.offsets.pop();
      this.offset.set(cursor);
    });
  }
  closeRun() {
    this.selected.set(undefined);
    this.items.set(undefined);
    this.offsets.length = 0;
    this.offset.set(0);
  }
  closeArchive() {
    this.closeRun();
    this.archive.set(undefined);
    this.cursors.length = 0;
    this.cursor.set(0);
  }
}
