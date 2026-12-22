import {
  LucideChartNoAxesColumn,
  LucideCircle,
  LucideFolderPen,
  LucideFolders,
  LucideGitCompare,
  LucideGitFork,
  LucideGitPullRequestDraft,
  LucideLink2,
  LucideLoader,
  LucidePanelRight,
  LucideScanText,
  LucideSquare,
  LucideSquarePen,
  LucideTextQuote,
  provideLucideIcons,
} from '@lucide/angular';
import { KIT_ICONS } from '../kit/icons.generated';

export const workspaceIcons = () =>
  provideLucideIcons(
    ...KIT_ICONS,
    LucideChartNoAxesColumn.icon,
    LucideCircle.icon,
    LucideFolderPen.icon,
    LucideFolders.icon,
    LucideGitCompare.icon,
    LucideGitFork.icon,
    LucideGitPullRequestDraft.icon,
    LucideLink2.icon,
    LucideLoader.icon,
    LucidePanelRight.icon,
    LucideScanText.icon,
    LucideSquare.icon,
    LucideSquarePen.icon,
    LucideTextQuote.icon,
  );
