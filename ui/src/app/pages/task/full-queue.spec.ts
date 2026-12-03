import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { DevelopmentApi, QueuedMessage, Run } from '../../core/api/development.api';
import { fullQueue } from './full-queue';
import { run } from './task.fixtures';

const preview: QueuedMessage = {
  id: 'user-1', text: 'Preview…', truncated: true, attachments: [], at: '2026-10-22T12:20:00Z',
};
const full = { ...preview, text: 'Full masked text', truncated: false };

describe('Full text of waiting messages', () => {
  it('keeps a full message from a send response across list refreshes until it leaves the queue', () => {
    const current = signal(run({ queue: [full] }));
    const read = vi.fn();
    TestBed.configureTestingModule({ providers: [{ provide: DevelopmentApi, useValue: { run: read } }] });
    const queue = TestBed.runInInjectionContext(() => fullQueue(current));
    TestBed.tick();
    expect(queue()).toEqual([full]);
    current.set(run({ queue: [preview] }));
    TestBed.tick();
    expect(queue()).toEqual([full]);
    expect(read).not.toHaveBeenCalled();
    current.set(run({ queue: [] }));
    expect(queue()).toEqual([]);
  });

  it('ignores a previous recipient’s detail read even when a waiting message has the same ID', async () => {
    let complete!: (result: Run) => void;
    const pending = new Promise<Run>(resolve => { complete = resolve; });
    const current = signal(run({ queue: [preview] }));
    const read = vi.fn().mockReturnValueOnce(pending).mockRejectedValueOnce(new Error('Offline'));
    TestBed.configureTestingModule({ providers: [{ provide: DevelopmentApi, useValue: { run: read } }] });
    const queue = TestBed.runInInjectionContext(() => fullQueue(current));
    TestBed.tick();
    current.set(run({ agentGeneration: 1, queue: [preview] }));
    TestBed.tick();
    complete(run({ queue: [full] }));
    await pending;
    expect(queue()).toEqual([preview]);
    expect(read).toHaveBeenCalledTimes(2);
  });
});
