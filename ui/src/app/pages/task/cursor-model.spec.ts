import { describe, expect, it } from 'vitest';
import {
  cursorFastVariant, cursorModelEffort, cursorModelFast, cursorModelLabel, cursorSpeeds,
} from './cursor-model';

describe('Cursor model display', () => {
  const id = 'gemini-4-neon[context=300k,reasoning_effort=high]';

  it('shows a readable name even before loading the account catalog', () => {
    expect(cursorModelLabel(id)).toBe('Gemini 4 Neon');
    expect(cursorModelLabel(id, id)).toBe('Gemini 4 Neon');
    expect(cursorModelLabel(id, 'gemini-4-neon (300k, high)')).toBe('Gemini 4 Neon');
    expect(cursorModelLabel(id, 'Gemini Neon')).toBe('Gemini 4 Neon');
    expect(cursorModelLabel('gemini-7.12-carbon[]', 'Gemini Carbon')).toBe('Gemini 7.12 Carbon');
    expect(cursorModelLabel('default[]')).toBe('Auto');
  });

  it('reads the inherited reasoning level from the selected variant', () => {
    expect(cursorModelEffort(id)).toBe('high');
    expect(cursorModelEffort('gpt[effort=xhigh,fast=false]')).toBe('xhigh');
    expect(cursorModelEffort('sol[reasoning=high,thinking=true]')).toBe('high');
    expect(cursorModelEffort('grok[thinking=false]')).toBeNull();
    expect(cursorModelEffort('default[]')).toBeNull();
  });

  it('uses provider display names and keeps variants distinguishable in a list', () => {
    expect(cursorModelLabel('gpt-5.2[fast=true]', 'GPT-5.2')).toBe('GPT-5.2');
    expect(cursorModelLabel(id, 'Gemini 4 Neon', 'variant')).toBe('Gemini 4 Neon (300k, High)');
    expect(cursorModelLabel(id, 'Gemini 4 Neon', 'settings')).toBe('Gemini 4 Neon (300k)');
    expect(cursorModelLabel('sol[thinking=true,reasoning=high]', 'Sol', 'settings')).toBe('Sol (Thinking)');
    expect(cursorModelLabel('test-model[context=1m,fast=true]', 'Test Model', 'variant'))
      .toBe('Test Model (1m, Fast)');
  });
});

describe('Cursor Fast mode', () => {
  const slow = 'grok-4.7[context=256k,reasoning_effort=high,fast=false]';
  const fast = 'grok-4.7[fast=true,reasoning_effort=high,context=256k]';
  const others = ['grok-4.7[fast=true,reasoning_effort=low,context=256k]', 'grok-4.8[context=256k,reasoning_effort=high,fast=true]'];
  const options = [...others, fast, slow].map(id => ({ id, label: 'Grok' }));

  it('selects the exact offered counterpart in both directions while preserving all other parameters', () => {
    expect(cursorFastVariant(slow, options)).toEqual({ enabled: false, target: fast });
    expect(cursorFastVariant(fast, options)).toEqual({ enabled: true, target: slow });
  });

  it('matches a saved variant independently of parameter order and uses an offered target verbatim', () => {
    const saved = 'grok-4.7[fast=false,reasoning_effort=high,context=256k]';
    expect(cursorFastVariant(saved, options)).toEqual({ enabled: false, target: fast });
  });

  it('recovers the native pair for an explicit effort, preserving family, context and current speed', () => {
    const current = 'grok-4.7[reasoning_effort=low,context=256k]';
    const target = 'grok-4.7[context=256k,fast=true,reasoning_effort=low]';
    const live = [current, target, 'grok-4.8[reasoning_effort=low,context=256k,fast=true]']
      .map(id => ({ id, label: 'Grok' }));
    expect(cursorFastVariant(slow, live, 'low')).toEqual({ enabled: false, target });
    expect(cursorFastVariant(slow, live, 'high')).toBeNull();
    expect(cursorFastVariant(slow, live.filter(o => o.id !== current), 'low')).toBeNull();
    expect(cursorFastVariant(slow.replace('256k', '1m'), live, 'low')).toBeNull();
  });

  it('requires the selected model and its matching counterpart to be offered', () => {
    expect(cursorFastVariant(slow, options.filter(m => m.id !== fast))).toBeNull();
    expect(cursorFastVariant(slow, options.filter(m => m.id !== slow))).toBeNull();
    expect(cursorFastVariant('default[]', options)).toBeNull();
  });

  it('recognizes a standard variant that omits the fast flag when its fast counterpart exists', () => {
    const standard = slow.replace(',fast=false', '');
    const offered = [standard, fast].map(id => ({ id, label: 'Grok' }));
    expect(cursorFastVariant(standard, offered)).toEqual({ enabled: false, target: fast });
    expect(cursorFastVariant(fast, offered)).toEqual({ enabled: true, target: standard });
  });
});

describe('Cursor variants of one model', () => {
  it('pairs the speeds of a model and leaves single variants alone', () => {
    const standard = { id: 'grok-4.7[context=256k,reasoning_effort=high]', label: 'Grok' };
    const fast = { id: 'grok-4.7[fast=true,reasoning_effort=high,context=256k]', label: 'Grok' };
    const low = { id: 'grok-4.7[context=256k,reasoning_effort=low]', label: 'Grok' };
    const plain = { id: 'composer-3', label: 'Composer' };
    const speeds = cursorSpeeds([fast, low, standard, plain]);
    expect(speeds.get(standard.id)).toEqual({ standard, fast });
    expect(speeds.get(fast.id)).toBe(speeds.get(standard.id));
    expect(speeds.get(low.id)).toEqual({ standard: low });
    expect(speeds.has(plain.id)).toBe(false);
    expect([standard, fast, plain].map(option => cursorModelFast(option.id))).toEqual([false, true, false]);
  });
});
