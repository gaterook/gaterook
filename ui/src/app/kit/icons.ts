import { Provider } from '@angular/core';
import {
  LucideArrowDownLeft, LucideBookOpen, LucideCirclePlay, LucideDynamicIcon, LucideHouse, LucideLaptop, LucideListOrdered, LucideMail,
  LucideMessagesSquare, LucideSettings2, LucideShare2, LucideUserRoundCheck, LucideUsersRound, provideLucideIcons,
} from '@lucide/angular';
import { KIT_ICONS } from './icons.generated';

/**
 * Registered Lucide icons (@lucide/angular 1.49.0), including compatibility aliases such as `trash-2`, `filter`,
 * and `history`. Icon data is bundled in `icons.generated.ts`. Icons are decorative (`aria-hidden`);
 * meaning is in the adjacent text.
 */
export function provideKitIcons(): Provider {
  // The Sharing pages' own icons, as the kit's Team, Overview and company cards use them, and the Tasks list's
  // In work and Up next, which the kit's task workspace draws from its script.
  return provideLucideIcons(...KIT_ICONS, LucideArrowDownLeft.icon, LucideHouse.icon, LucideLaptop.icon, LucideShare2.icon,
    LucideBookOpen.icon, LucideMessagesSquare.icon, LucideMail.icon, LucideSettings2.icon, LucideUserRoundCheck.icon, LucideUsersRound.icon,
    LucideCirclePlay.icon, LucideListOrdered.icon);
}

/** The icon component, under the kit's name. */
export { LucideDynamicIcon as GwIcon };
