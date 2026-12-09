import { modelFamily } from './model-family';

const model = (id: string, label = id) => modelFamily({ id, label });

describe('Model families in an account catalog', () => {
  it('reads versions on either side of a family and keeps model lines distinct', () => {
    const examples = [
      ['claude-4.6-sonnet-medium', 'claude-sonnet', [4, 6]],
      ['claude-sonnet-5-5-medium', 'claude-sonnet', [5, 5]],
      ['gpt-6.10-sol-xhigh-fast', 'gpt-sol', [6, 10]],
      ['cursor-grok-4.6-high', 'grok', [4, 6]],
      ['grok-4.7-medium', 'grok', [4, 7]],
      ['gemini-3.8-flash', 'gemini-flash', [3, 8]],
      ['gemini-4-neon-high', 'gemini-neon', [4]],
      ['muse-spark-1.3-high', 'muse-spark', [1, 3]],
      ['kimi-k3-low', 'kimi-k', [3]],
      ['kimi-k2.7-code', 'kimi-k-code', [2, 7]],
    ] as const;
    for (const [id, family, version] of examples) {
      expect(model(id)).toMatchObject({ family, version });
    }
  });

  it('reads an alias release from its own family label and gives a pinned ID precedence', () => {
    expect(model('sonnet[1m]', 'Sonnet 5.5 (1M context)')).toMatchObject({ family: 'claude-sonnet', version: [5, 5] });
    expect(model('haiku', 'Haiku')).toMatchObject({ family: 'claude-haiku', version: [] });
    expect(model('claude-opus-5-2', 'Opus 4.9')).toMatchObject({ family: 'claude-opus', version: [5, 2] });
    expect(model('auto', 'Auto (current, default)')).toBeNull();
    expect(model('unknown', 'Other 123')).toBeNull();
  });

  it('reads the variants Cursor names by their parameters like the slugs that spell them', () => {
    expect(model('grok-4.7[context=256k,reasoning_effort=high,fast=true]', 'grok-4.7 (256k, high, fast)'))
      .toEqual(model('grok-4.7-256k-high-fast'));
    expect(model('claude-opus-5[thinking=true,context=300k,effort=high,fast=false]'))
      .toMatchObject({ family: 'claude-opus', version: [5] });
    expect(model('gemini-3.1-pro[]')).toMatchObject({ family: 'gemini-pro', version: [3, 1] });
    expect(model('default[]', 'Auto')).toBeNull();
    const rank = (id: string) => model(id)!.variantRank;
    expect(rank('composer-2.5[]')).toBeGreaterThan(rank('composer-2.5[fast=true]'));
  });

  it('ranks snapshot dates after the numbered release and accepts both date spellings', () => {
    const snapshot = model('gpt-6.2-sol-20261106');
    expect(snapshot).toMatchObject({ family: 'gpt-sol', version: [6, 2, 0, 20261106] });
    expect(model('gpt-6.2-sol-2026-11-06')).toEqual(snapshot);
    expect(model('deepseek-v41-flash-1017-low', 'DeepSeek V4.1 Flash 1017 Low'))
      .toMatchObject({ family: 'deepseek-flash', version: [4, 1, 0, 1017] });
  });

  it('prefers the base model, then standard effort among variants of one release', () => {
    const rank = (id: string) => model(id)!.variantRank;
    expect(rank('composer-3')).toBeGreaterThan(rank('composer-3-fast'));
    expect(rank('gpt-7-sol-medium')).toBeGreaterThan(rank('gpt-7-sol-low'));
    expect(rank('gpt-7-sol-medium')).toBeGreaterThan(rank('gpt-7-sol-medium-fast'));
  });
});
