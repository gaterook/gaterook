import type { AgentModelOption } from '../../core/api/development.api';
import { modelFamily } from './model-family';

const CODEX = ['gpt-astra', 'gpt-sol', 'gpt-terra', 'gpt-luna'];
const CLAUDE = ['claude-fable', 'claude-opus', 'claude-sonnet', 'claude-haiku'];
const CURSOR = ['grok', 'claude-fable', 'claude-opus', 'gpt-astra', 'gpt-sol', 'gemini-neon', 'gemini-carbon'];

interface Candidate {
  readonly option: AgentModelOption;
  readonly version: readonly number[];
  readonly variantRank: number;
}

function cursorFamilies(latest: ReadonlyMap<string, Candidate>): string[] {
  // Fill the two remaining slots in catalog order when a preferred family is missing.
  const extras = new Set(['composer', 'deepseek', 'deepseek-flash', ...latest.keys()]);
  const available = [...extras].filter(family => latest.has(family) && !CURSOR.includes(family));
  return CURSOR.concat(available.slice(0, 2));
}

function compare(a: Candidate, b: Candidate): number {
  for (let i = 0; i < Math.max(a.version.length, b.version.length); i++) {
    const difference = (a.version[i] ?? 0) - (b.version[i] ?? 0);
    if (difference) return difference;
  }
  return Number(!!a.option.favorite) - Number(!!b.option.favorite) || a.variantRank - b.variantRank;
}

/** Null delegates to the usual provider shortlist. An empty list means no requested families are available. */
export function latestModels(agent: string, options: readonly AgentModelOption[]): AgentModelOption[] | null {
  const families = agent === 'codex' ? CODEX : agent === 'claude-code' ? CLAUDE : undefined;
  if (!families && agent !== 'cursor') return null;

  const latest = new Map<string, Candidate>();
  for (const option of options) {
    const model = modelFamily(option);
    if (!model || (families && !families.includes(model.family))) continue;
    const candidate = { option, version: model.version, variantRank: model.variantRank };
    const previous = latest.get(model.family);
    if (!previous || compare(candidate, previous) > 0) latest.set(model.family, candidate);
  }

  return (families ?? cursorFamilies(latest)).flatMap(family => {
    const winner = latest.get(family);
    return winner ? [winner.option] : [];
  });
}
