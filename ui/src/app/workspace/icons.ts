import {
  LucideFolders,
  LucideChartNoAxesColumn,
  LucidePanelRight,
  LucideSquarePen,
  provideLucideIcons,
} from '@lucide/angular';
import { KIT_ICONS } from '../kit/icons.generated';

export const workspaceIcons = () =>
  provideLucideIcons(
    ...KIT_ICONS,
    LucideFolders.icon,
    LucideSquarePen.icon,
    LucidePanelRight.icon,
    LucideChartNoAxesColumn.icon,
  );
