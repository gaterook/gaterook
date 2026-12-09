import type { AgentModelOption } from '../../core/api/development.api';

interface ModelFamily {
  readonly family: string;
  readonly version: readonly number[];
  readonly variantRank: number;
}

const CLAUDE_ALIAS = /^(?:fable|opus|sonnet|haiku)$/;
const MODIFIER = /^(?:none|minimal|low|medium|high|xhigh|max|extra|fast|thinking|latest|preview|\d+[km])$/;
// Cursor's session names a variant by its parameters: grok-4.7[context=256k,reasoning_effort=high,fast=true].
const PARAMETERS = /\[((?:[\w.-]+=[\w.-]+)(?:,[\w.-]+=[\w.-]+)*)?\]$/;

/** Turns a variant's parameters into the modifiers a slug spells: grok-4.7-256k-high-fast. */
function withoutParameters(id: string): string {
  return id.replace(PARAMETERS, (_match, parameters: string | undefined) => (parameters ?? '').split(',')
    .map(parameter => {
      const [key, value] = parameter.split('=');
      return value === 'true' ? key : value === 'false' ? '' : value;
    })
    .filter(Boolean).map(token => '-' + token).join(''));
}

function parseName(name: string): ModelFamily {
  const tokens = name.toLowerCase().replace(/\([^)]*\)/g, '').replace(/\[(\d+[km])\]/g, '-$1')
    .replace(/^(?:cursor-|openai\/|anthropic\/)/, '').split(/[-_\s]+/).filter(Boolean);
  const words: string[] = [];
  const version: number[] = [];
  let variantRank = 0;

  // Dates rank snapshots of the same release. A date on 4.1 must stay below 4.1.1.
  const base = tokens.filter(token => {
    if (!MODIFIER.test(token)) return true;
    variantRank -= token === 'medium' ? 1 : 2;
    return false;
  }).join('-');
  const snapshot = /-(20\d{2}-?\d{2}-?\d{2}|(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))$/.exec(base);
  for (const token of (snapshot ? base.slice(0, snapshot.index) : base).split('-')) {
    // Versions can precede or follow the family and use dots or dashes. Kimi K3 and
    // DeepSeek V4.1 attach a letter to the major version.
    const part = /^([a-z]*)(\d+(?:\.\d+)*)$/.exec(token);
    if (part) {
      if (part[1] && part[1] !== 'v') words.push(part[1]);
      version.push(...part[2].split('.').map(Number));
    } else if (token) {
      words.push(token);
    }
  }
  if (snapshot) {
    while (version.length < 3) version.push(0);
    version.push(Number(snapshot[1].replace(/-/g, '')));
  }
  const family = words.join('-');
  return { family: CLAUDE_ALIAS.test(family) ? 'claude-' + family : family, version, variantRank };
}

/** Read the family from the offered ID, keeping distinct lines such as Gemini Pro and Flash. */
export function modelFamily(option: AgentModelOption): ModelFamily | null {
  // Cursor sometimes packs the dotted version into an ID (DeepSeek V4.1 -> v41).
  // Restore its separators only when the display version has exactly those digits.
  const dotted = /\bv(\d+(?:\.\d+)+)\b/i.exec(option.label)?.[1];
  const slug = withoutParameters(option.id);
  const id = dotted ? slug.replace(/\bv(\d+)\b/i, (token, digits: string) =>
    digits === dotted.replace(/\./g, '') ? 'v' + dotted : token) : slug;
  const parsed = parseName(id);
  if (!parsed.family || parsed.family === 'auto' || parsed.family === 'default') return null;
  if (parsed.version.length) return parsed;

  // Claude Code offers aliases such as "opus" and "sonnet[1m]" with the release in their label.
  const display = parseName(option.label);
  if (display.family === parsed.family && display.version.length) return { ...parsed, version: display.version };
  if (parsed.family.startsWith('claude-') && CLAUDE_ALIAS.test(parsed.family.slice(7))) return parsed;
  return null;
}
