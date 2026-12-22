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

/** What a label adds to the model's name: nothing, the settings beside its effort, or the whole variant. */
export type CursorLabelDetail = 'name' | 'settings' | 'variant';

/** The button needs the model name. The list also names the settings that distinguish options. */
export function cursorModelLabel(id: string, catalogLabel?: string, detail: CursorLabelDetail = 'name'): string {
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
  if (detail === 'name' || !choice) return display;
  const effort = detail === 'settings' ? effortParameter(choice) : undefined;
  const details: string[] = [];
  for (const [name, value] of choice.parameters) {
    if (value === 'false' || name === effort) continue;
    details.push(value === 'true' ? title(name.replaceAll('_', ' ')) : name === 'context' ? value : title(value));
  }
  return details.length ? `${display} (${details.join(', ')})` : display;
}

/**
 * The model a saved effort belongs to. Neither the speed nor the effort a variant comes with makes it another model.
 * Other agents have no variants: their ID is the key.
 */
export function savedEffortKey(agent: string, id: string): string {
  const model = agent === 'cursor' ? variant(id) : null;
  if (!model) return id;
  const effort = effortParameter(model);
  const settings = [...model.parameters].filter(([name]) => name !== 'fast' && name !== effort);
  return settings.length ? `${model.base}[${settings.map(pair => pair.join('=')).sort().join()}]` : model.base;
}

/** The effort last chosen for a model, while its provider still offers that level. */
export function savedEffort(
  saved: Readonly<Record<string, string>> | undefined, agent: string, model: string, levels: readonly string[],
): string {
  const key = savedEffortKey(agent, model);
  return saved && Object.hasOwn(saved, key) && levels.includes(saved[key]) ? saved[key] : '';
}

export function cursorModelFast(id: string): boolean {
  return variant(id)?.parameters.get('fast') === 'true';
}

/** The offered variants of a model that differ only in speed. */
export interface CursorSpeeds {
  standard?: AgentModelOption;
  fast?: AgentModelOption;
}

/** The speeds of every offered variant, by its ID. */
export function cursorSpeeds(options: readonly AgentModelOption[]): ReadonlyMap<string, CursorSpeeds> {
  const models = new Map<string, CursorSpeeds>();
  const byId = new Map<string, CursorSpeeds>();
  for (const option of options) {
    const model = variant(option.id);
    if (!model) continue;
    const speed = model.parameters.get('fast') === 'true' ? 'fast' : 'standard';
    model.parameters.delete('fast');
    const key = `${model.base}[${[...model.parameters].map(pair => pair.join('=')).sort().join()}]`;
    const speeds = models.get(key) ?? {};
    models.set(key, speeds);
    speeds[speed] ??= option;
    byId.set(option.id, speeds);
  }
  return byId;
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
