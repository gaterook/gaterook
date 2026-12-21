import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Migration } from './model';
import { workspaceIcons } from './icons';
import { WorkspaceUpgrade } from './upgrade';

describe('Workspace upgrade', () => {
  const source: Migration = {
    present: true,
    code: 'PENDING',
    schema: 132,
    services: 2,
    disabled: 1,
    trackers: 1,
    accounts: 1,
    runs: 4,
  };
  const inventory: Migration = { ...source, code: 'EXPORTER_REQUIRED' };
  const report = {
    history: {
      inventory: 4,
      disabled: 2,
      blocked: 1,
      needsAction: 0,
      alreadyMapped: 1,
      credentials: 0,
    },
  };
  const row = { id: 'first', agent: 'Example', state: 'interrupted', createdAt: 5000, events: 2 };
  const transfer = vi.fn(async (_input: object) => ({ value: { ...inventory, imported: report } }));
  beforeEach(() => {
    TestBed.configureTestingModule({ imports: [WorkspaceUpgrade], providers: [workspaceIcons()] });
    window.workspace = {
      'migration.inspect': async () => ({ value: inventory }),
      'migration.transfer': transfer,
    };
  });
  afterEach(() => {
    delete window.workspace;
    transfer.mockClear();
  });
  function setup(input = source) {
    const fixture = TestBed.createComponent(WorkspaceUpgrade);
    fixture.componentRef.setInput('source', input);
    fixture.detectChanges();
    return {
      fixture,
      view: fixture.nativeElement as HTMLElement,
      upgrade: fixture.componentInstance,
    };
  }
  it('sends only the explicitly selected section after an inventory, once', async () => {
    const { fixture, view, upgrade } = setup();
    expect(view.querySelector('select')).toBeNull();
    upgrade.scope.set('all');
    await upgrade.transfer();
    expect(transfer).not.toHaveBeenCalled();
    await upgrade.inspect();
    fixture.detectChanges();
    expect(upgrade.scope()).toBe('');
    expect(view.textContent).toContain('2 services');
    const select = view.querySelector('select')!;
    select.value = 'history';
    select.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    await Promise.all([upgrade.transfer(), upgrade.transfer()]);
    expect(transfer.mock.calls).toEqual([[{ scope: 'history' }]]);
    expect(upgrade.scope()).toBe('');
    fixture.detectChanges();
    expect(view.textContent).toContain('1 blocked');
    expect(view.textContent).toContain('Browse history');
  });
  it('requires a new inspection after uncertainty and never retries the write', async () => {
    window.workspace!['migration.transfer'] = vi.fn(async () => ({ error: 'OUTCOME_UNKNOWN' }));
    const { upgrade } = setup();
    await upgrade.inspect();
    upgrade.scope.set('all');
    await upgrade.transfer();
    expect(upgrade.error()).toContain('unknown');
    expect(upgrade.preview()).toBeUndefined();
    upgrade.scope.set('all');
    await upgrade.transfer();
    expect(window.workspace!['migration.transfer']).toHaveBeenCalledTimes(1);
  });
  it('keeps the read-only archive separate even if the source is gone, with no rendering of HTML', async () => {
    const archive = vi.fn(async (input: object) => ({
      value: {
        rows: [{ ...row, id: 'cursor' in input && input.cursor === 1 ? 'second' : 'first' }],
        more: true,
      },
    }));
    const items = vi.fn(async (_input: object) => ({
      value: { rows: [{ kind: 'note', text: '<img src=x onerror="alert(1)">' }], more: true },
    }));
    window.workspace!['migration.archive'] = archive;
    window.workspace!['migration.items'] = items;
    const { fixture, view, upgrade } = setup({ ...source, present: false, imported: report });
    expect(view.textContent).not.toContain('Inspect current database');
    await upgrade.openArchive();
    await upgrade.openArchive(1);
    const record = upgrade.archive()!.rows[0];
    await upgrade.openRun({ ...record, id: 'forged' });
    expect(items).not.toHaveBeenCalled();
    await upgrade.openRun(record);
    await upgrade.openRun(record, 1);
    expect(items.mock.calls).toEqual([
      [{ id: 'second', cursor: 0 }],
      [{ id: 'second', cursor: 1 }],
    ]);
    fixture.detectChanges();
    expect(view.querySelector('img, a, textarea')).toBeNull();
    expect(view.textContent).toContain('<img src=x');
    await upgrade.openRun(record, upgrade.previousOffset());
    expect(upgrade.offset()).toBe(0);
    upgrade.closeRun();
    expect(upgrade.items()).toBeUndefined();
    await upgrade.openArchive(upgrade.previousCursor());
    expect(archive.mock.calls).toEqual([[{ cursor: 0 }], [{ cursor: 1 }], [{ cursor: 0 }]]);
    upgrade.closeArchive();
    expect(upgrade.archive()).toBeUndefined();
    expect(transfer).not.toHaveBeenCalled();
  });
  it('shows imported tracker status and verifies only the requested scopes without entering credentials', async () => {
    const imported = { trackers: { ...report.history, needsAction: 2 } };
    const account = { provider: 'jira', host: 'example.atlassian.net', account: '…1234' };
    let linked = false;
    const list = vi.fn(async () => ({
      value: [
        { ...account, id: 'one', reason: linked ? 'linked' : 'verify' },
        { ...account, id: 'two', reason: 'sign_in' },
        { ...account, id: 'three', reason: 'review', host: '' },
        { ...account, id: 'four', reason: 'verify', account: '' },
      ],
    }));
    const verify = vi.fn(async (_input: object) => {
      linked = true;
      return { value: true };
    });
    window.workspace!['migration.trackers'] = list;
    window.workspace!['migration.verify'] = verify;
    const { view, fixture, upgrade } = setup({ ...source, imported });
    await vi.waitFor(() => expect(upgrade.trackers()).toHaveLength(4));
    fixture.detectChanges();
    expect(verify).not.toHaveBeenCalled();
    expect(view.textContent).toContain('Review required');
    expect(view.textContent).toContain('Sign in required');
    expect(view.textContent).toContain('…1234');
    for (const row of upgrade.trackers().slice(1)) {
      upgrade.chooseTracker(row);
      expect(upgrade.tracker()).toBeUndefined();
    }
    const item = upgrade.trackers()[0];
    upgrade.chooseTracker({ ...item, id: 'forged' });
    expect(upgrade.tracker()).toBeUndefined();
    upgrade.chooseTracker(item);
    fixture.detectChanges();
    const fields = view.querySelectorAll('input');
    expect(fields.length).toBe(1);
    expect(fields[0].placeholder).toBe('APP, OPS');
    await upgrade.verifyTracker();
    expect(verify).not.toHaveBeenCalled();
    upgrade.scopes.set(' APP, OPS ');
    await Promise.all([upgrade.verifyTracker(), upgrade.verifyTracker()]);
    fixture.detectChanges();
    expect(verify.mock.calls).toEqual([[{ id: 'one', scope: 'APP, OPS' }]]);
    expect(list).toHaveBeenCalledTimes(2);
    expect(view.textContent).toContain('Connected');
    expect(view.querySelector('input')).toBeNull();
    expect(upgrade.scopes()).toBe('');
  });
  it.each(['HISTORY_INTEGRITY', 'HISTORY_SEQUENCE'])(
    'withholds the transcript when the source reports %s',
    async (transcriptIssue) => {
      window.workspace!['migration.archive'] = async () => ({
        value: { rows: [{ ...row, events: 0, transcriptIssue }], more: false },
      });
      const items = vi.fn(async () => ({ value: { rows: [], more: false } }));
      window.workspace!['migration.items'] = items;
      const { fixture, view, upgrade } = setup({ ...source, imported: report });
      await upgrade.openArchive();
      fixture.detectChanges();
      expect(view.textContent).toContain('Messages withheld');
      expect(view.textContent).not.toContain('0 events');
      await upgrade.openRun(upgrade.archive()!.rows[0]);
      fixture.detectChanges();
      expect(view.textContent).toContain('Read-only run details');
      expect(view.textContent).toContain('could not verify');
      expect(view.textContent).not.toContain('no archived events');
      expect(items).not.toHaveBeenCalled();
    },
  );
  it('identifies the signed transfer components when the operation is unavailable', async () => {
    window.workspace!['migration.transfer'] = async () => ({ error: 'UNAVAILABLE' });
    const { upgrade } = setup();
    await upgrade.inspect();
    upgrade.scope.set('services');
    await upgrade.transfer();
    expect(upgrade.error()).toContain('signed transition reader and destination importer');
    expect(upgrade.preview()).toBeUndefined();
  });
  it('prevents transfer after source validation fails', async () => {
    window.workspace!['migration.inspect'] = async () => ({
      value: { ...source, code: 'TRUST_FAILED' },
    });
    const { upgrade, view, fixture } = setup();
    await upgrade.inspect();
    upgrade.scope.set('trackers');
    await upgrade.transfer();
    fixture.detectChanges();
    expect(view.querySelector('select')).toBeNull();
    expect(view.textContent).toContain('could not be verified');
    expect(transfer).not.toHaveBeenCalled();
  });
});
