import type { AgentModelOption } from '../../core/api/development.api';

/** Cursor identifies ACP model variants by their base ID and unordered named parameters. */
interface CursorVariant {
  base: string;
  parameters: Map<string, string>;
}

function variant(id: string): CursorVariant | null {
  const match = /^([^\[\]]+)\[((?:[\w.-]+=[\w.-]+(?:,[\w.-]+=[\w.-]+)*)?)\]$/.exec(id);
  if (!match) return null;
  const parameters = new Map<string, string>();
  for (const entry of match[2] ? match[2].split(',') : []) {
    const [name, value] = entry.split('=');
    if (parameters.has(name)) return null;
    parameters.set(name, value);
  }
  // Cursor can omit fast=false from a standard model's ID.
  if (!parameters.has('fast')) parameters.set('fast', 'false');
  return { base: match[1], parameters };
}

function effortParameter(model: CursorVariant): string | undefined {
  return ['reasoning_effort', 'effort', 'reasoning', 'thinking'].find(key => {
    const value = model.parameters.get(key);
    return value !== undefined && value !== 'true' && value !== 'false';
  });
}

export function cursorModelEffort(id: string): string | null {
  const model = variant(id);
  if (!model) return null;
  const key = effortParameter(model);
  return key ? model.parameters.get(key)! : null;
}

function matchVariant(model: CursorVariant, options: readonly AgentModelOption[]): AgentModelOption | undefined {
  return options.find(option => {
    const other = variant(option.id);
    return other?.base === model.base && other.parameters.size === model.parameters.size &&
      [...model.parameters].every(([key, value]) => other.parameters.get(key) === value);
  });
}

/** Return the offered ID, including its native parameter order. */
export function cursorModelOption(id: string, options: readonly AgentModelOption[]): AgentModelOption | undefined {
  const exact = options.find(option => option.id === id);
  if (exact) return exact;
  const model = variant(id);
  return model ? matchVariant(model, options) : undefined;
}

function title(word: string): string {
  if (word.toLowerCase() === 'gpt') return 'GPT';
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/** The button needs the model name. The list also names the settings that distinguish options. */
export function cursorModelLabel(id: string, catalogLabel?: string, includeVariant = false): string {
  const choice = variant(id);
  const base = choice?.base ?? id;
  if (base === 'default') return 'Auto';
  // Older catalogs decorate a raw slug with its parameter values, or use the whole ACP ID as the label.
  const label = catalogLabel?.trim();
  let display = label && label !== id && label !== base && !label.startsWith(base + ' (')
    ? label : base.split(/[-_]+/).map(title).join(' ');
  // Cursor can omit the Gemini release from the display name while keeping it in the ID.
  const gemini = /^gemini-(\d+(?:[.-]\d+)*)-([a-z]+)$/i.exec(base);
  if (gemini && display.toLowerCase() === 'gemini ' + gemini[2].toLowerCase()) {
    display = 'Gemini ' + gemini[1].replaceAll('-', '.') + ' ' + title(gemini[2]);
  }
  if (!includeVariant || !choice) return display;
  const details: string[] = [];
  for (const [name, value] of choice.parameters) {
    if (value === 'false') continue;
    details.push(value === 'true' ? title(name.replaceAll('_', ' ')) : name === 'context' ? value : title(value));
  }
  return details.length ? `${display} (${details.join(', ')})` : display;
}

/** Keep the provider's exact ID and every other setting when switching between offered speeds. */
export function cursorFastVariant(id: string, options: readonly AgentModelOption[], effort = '') {
  const current = variant(id);
  if (!current) return null;
  const fast = current.parameters.get('fast');
  if (fast !== 'true' && fast !== 'false') return null;
  if (!matchVariant(current, options)) {
    // A saved base variant can disappear from the catalog after an independent effort change.
    // Require both native speeds at that same effective effort and preserve every other parameter.
    const key = effortParameter(current);
    if (!effort || !key) return null;
    current.parameters.set(key, effort);
    if (!matchVariant(current, options)) return null;
  }
  current.parameters.set('fast', fast === 'true' ? 'false' : 'true');
  const target = matchVariant(current, options);
  return target ? { enabled: fast === 'true', target: target.id } : null;
}
