import { runUsage } from './run-usage';
import { item } from './task.fixtures';

const now = new Date(2026, 9, 22, 14, 30).getTime();
const reset = now / 1000 + 3600;
const usage = (seq: number, payload: Record<string, unknown>) => item(seq, 'usage', { agentGeneration: 1, ...payload });

describe('Composer usage', () => {
  it('uses the latest readings independently of row position and never sums cumulative tokens', () => {
    const report = runUsage([
      usage(9, { contextUsed: 500, contextWindow: 2000 }),
      usage(10, { plan: 'Pro', windows: [
        { label: '5-hour limit', usedPercent: 0, resetsAt: reset },
        { label: 'Weekly limit', usedPercent: 99.8 },
      ] }),
      usage(5, { contextUsed: 1000, contextWindow: 2000 }),
      usage(6, { windows: [] }),
      usage(11, { inputTokens: 1000000, outputTokens: 200 }),
      usage(12, { agentGeneration: 2, contextUsed: 2000, contextWindow: 2000 }),
    ], 1, now);
    expect(report).toMatchObject({
      context: {
        summary: '1,500 tokens left', indicator: { fraction: 0.25, level: null },
        meters: [{ label: 'Context', detail: '500 of 2,000 tokens used' }],
      },
      limits: {
        title: 'Plan usage limits · Pro', summary: 'Weekly limit · 99.8% used', indicator: { fraction: 99.8 / 100, level: 'warn' },
        meters: [
          { label: '5-hour limit', value: '0% used', detail: '100% left · Resets today at 15:30' },
          { label: 'Weekly limit', value: '99.8% used', detail: '0.2% left' },
        ],
      },
    });
  });

  it('drops each window when it resets and hides accounts from previous agents', () => {
    const rows = [usage(1, { windows: [
      { label: '5-hour limit', usedPercent: 80, resetsAt: reset },
      { label: 'Weekly limit', usedPercent: 71, resetsAt: reset + 100 },
    ] })];
    expect(runUsage(rows, 2, now)).toBeNull();
    expect(runUsage(rows, 1, reset * 1000)).toMatchObject({ context: null, limits: { summary: 'Weekly limit · 71% used', indicator: { fraction: 0.71 } } });
    expect(runUsage(rows, 1, (reset + 100) * 1000)).toBeNull();
  });

  it('shows known counts and reset times without guessing the missing percentages', () => {
    const partial = usage(1, { contextUsed: 1000, contextWindow: null });
    const limited = usage(2, { windows: [], limitReached: true, limitScope: 'account', limitResetsAt: reset });
    const report = runUsage([partial, limited], 1, now);
    expect(report?.context).toMatchObject({ indicator: null, meters: [], summary: expect.stringContaining('1,000 tokens in use') });
    expect(report?.limits).toMatchObject({ indicator: null, meters: [], summary: expect.stringContaining('15:30') });
    expect(runUsage([limited], 1, reset * 1000)).toBeNull();
    expect(runUsage([partial, limited], 2, now)).toBeNull();
  });

  it('omits invalid and legacy readings without inventing capacity', () => {
    const rows = [usage(1, { inputTokens: 45, limit: '100%', windows: [null, {}, { label: 'Plan', usedPercent: -1 }] })];
    for (const [contextUsed, contextWindow] of [[1, 0], [null, 4], [-1, 100], [5, Infinity], [1.5, 10]]) {
      expect(runUsage([...rows, usage(2, { contextUsed, contextWindow })], 1, now)).toBeNull();
    }
    expect(runUsage([usage(3, { contextUsed: 101, contextWindow: 100 })], 1, now))
      .toMatchObject({ context: { summary: '0 tokens left', indicator: { fraction: 1, level: 'critical' } }, limits: null });
  });
});
