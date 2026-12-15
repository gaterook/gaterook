import { ChangeDetectionStrategy, Component, afterRenderEffect, inject, input, viewChild } from '@angular/core';
import { RunItem } from '../../core/api/development.api';
import { clockTime, formatCount, shortDate } from '../../core/time/time-format';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { MenuService } from '../../kit/menu.service';

interface UsageMeter {
  label: string;
  used: number;
  max: number;
  value: string;
  detail: string;
  fraction: number;
  level: 'warn' | 'critical' | null;
}

interface UsagePanel {
  kind: 'context' | 'limits';
  title: string;
  summary: string;
  indicator: UsageMeter | null;
  meters: UsageMeter[];
}

export interface RunUsage {
  context: UsagePanel | null;
  limits: UsagePanel | null;
}

/**
 * Claude Code and Codex report context and plan limits on every run. Another agent shows a meter only
 * after it reports one, so the toolbar does not keep a placeholder for a reading that may never arrive.
 */
export function reportsUsageMeters(agentId: string): boolean {
  return agentId === 'claude-code' || agentId === 'codex';
}

/** A control for an agent that reports this meter. An absent measurement is different from a reported zero. */
export function unreportedUsage(kind: UsagePanel['kind'], agent: string): UsagePanel {
  const context = kind === 'context';
  const what = context ? 'context usage for this conversation' : 'plan limits for this account';
  return { kind, title: context ? 'Context window' : 'Plan usage limits',
    summary: agent + " hasn't reported " + what + '.', indicator: null, meters: [] };
}

const percent = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });

function percentage(value: number): string {
  if (value > 99.9 && value < 100) return '>99.9%';
  if (value > 0 && value < 0.1) return '<0.1%';
  return percent.format(value) + '%';
}

function meter(reading: Omit<UsageMeter, 'fraction' | 'level'>): UsageMeter {
  const fraction = reading.used / reading.max;
  return { ...reading, fraction, level: fraction >= 1 ? 'critical' : fraction >= 0.9 ? 'warn' : null };
}

function contextPanel(payload?: RunItem['payload']): UsagePanel | null {
  const used = payload?.['contextUsed'];
  const size = payload?.['contextWindow'];
  if (typeof used === 'number' && Number.isSafeInteger(used) && used >= 0 && size == null) {
    return { kind: 'context', title: 'Context window', indicator: null, meters: [],
      summary: (used === 1 ? '1 token' : formatCount(used) + ' tokens') + " in use. The agent hasn't reported the window size." };
  }
  if (typeof used !== 'number' || !Number.isSafeInteger(used) || used < 0 ||
      typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) return null;
  const left = Math.max(0, size - used);
  const value = left === 1 ? '1 token left' : formatCount(left) + ' tokens left';
  const context = meter({
    label: 'Context', used: Math.min(used, size), max: size, value,
    detail: formatCount(used) + ' of ' + formatCount(size) + ' tokens used',
  });
  return { kind: 'context', title: 'Context window', summary: value, indicator: context, meters: [context] };
}

function limitsPanel(now: number, payload?: RunItem['payload']): UsagePanel | null {
  const windows = payload?.['windows'];
  if (!Array.isArray(windows)) return null;
  const meters: UsageMeter[] = [];
  for (const window of windows) {
    if (!window || typeof window !== 'object') continue;
    const { label, usedPercent, resetsAt } = window;
    if (typeof label !== 'string' || !label || !Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) continue;
    let detail = percentage(100 - usedPercent) + ' left';
    if (Number.isSafeInteger(resetsAt) && resetsAt > 0 && resetsAt <= 8.64e12) {
      const reset = resetsAt * 1000;
      if (reset <= now) continue;
      const day = shortDate(reset, now);
      detail += ' · Resets ' + (day === 'Today' ? 'today' : day) + ' at ' + clockTime(reset, false);
    }
    meters.push(meter({ label, used: usedPercent, max: 100, value: percentage(usedPercent) + ' used', detail }));
  }
  const plan = payload?.['plan'];
  const title = 'Plan usage limits' + (typeof plan === 'string' && plan ? ' · ' + plan : '');
  if (!meters.length) {
    const reset = payload?.['limitResetsAt'];
    if (payload?.['limitReached'] === true && payload?.['limitScope'] === 'account' &&
        typeof reset === 'number' && Number.isSafeInteger(reset) && reset <= 8.64e12 && reset * 1000 > now) {
      return { kind: 'limits', title, indicator: null, meters: [],
        summary: 'Account limit reached. Resets ' + shortDate(reset * 1000, now) + ' at ' + clockTime(reset * 1000, false) + '.' };
    }
    return null;
  }
  const fullest = meters.reduce((a, b) => a.used >= b.used ? a : b);
  return {
    kind: 'limits', title,
    summary: fullest.label + ' · ' + fullest.value, indicator: fullest, meters,
  };
}

/** Context and quota reports update different items in place. Neither is a cumulative token counter. */
export function runUsage(items: readonly RunItem[], generation: number, now: number): RunUsage | null {
  let context: RunItem | undefined;
  let quota: RunItem | undefined;
  for (const item of items) {
    if (item.kind !== 'usage' || item.payload['agentGeneration'] !== generation) continue;
    if ('contextUsed' in item.payload && (!context || item.seq > context.seq)) context = item;
    if ('windows' in item.payload && (!quota || item.seq > quota.seq)) quota = item;
  }
  const usage = { context: contextPanel(context?.payload), limits: limitsPanel(now, quota?.payload) };
  return usage.context || usage.limits ? usage : null;
}

@Component({
  selector: 'div[gwRunUsage]',
  imports: [GwIcon, GwMenu, GwMenuTrigger],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-menu-host' },
  templateUrl: './run-usage.html',
})
export class GwRunUsage {
  readonly gwRunUsage = input.required<UsagePanel>();
  private readonly panel = viewChild(GwMenu);
  private readonly menus = inject(MenuService);

  constructor() {
    // Another window can arrive or expire while the popover is open above the message box.
    afterRenderEffect(() => {
      if (!this.panel()?.open) return;
      this.gwRunUsage();
      this.menus.place();
    });
  }
}
