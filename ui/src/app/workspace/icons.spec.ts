import * as lucide from '@lucide/angular';
import type { LucideIconData } from '@lucide/angular';
import { KIT_ICONS } from '../kit/icons.generated';
import { WORKSPACE_ICONS } from './icons';

describe('workspace icons', () => {
  const published = new Map(
    Object.values(lucide)
      .map((value) => (value as { icon?: LucideIconData }).icon)
      .filter((icon) => !!icon?.name)
      .map((icon) => [icon!.name, icon!]),
  );

  it('are the icons of the installed package', () => {
    for (const icon of WORKSPACE_ICONS) expect(icon).toEqual(published.get(icon.name));
  });

  it('are missing in the set of the kit', () => {
    const kit = new Set(KIT_ICONS.map((icon) => icon.name));
    expect(WORKSPACE_ICONS.filter((icon) => kit.has(icon.name))).toEqual([]);
  });
});
