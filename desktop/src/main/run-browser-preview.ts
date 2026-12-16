import type { WebContents } from 'electron';
import { developmentRunId } from './development-runs.ts';

interface PreviewTab {
  readonly id: string;
  readonly crashed: boolean;
  readonly load: { readonly error?: number };
  readonly cdp: { readonly contents: Pick<WebContents, 'capturePage' | 'getURL' | 'isDestroyed' | 'isLoadingMainFrame'> };
}

/**
 * The task window's thumbnail of its hidden tab. Capture the painted surface directly, leaving the agent's screenshot
 * coordinates and the run's idle clock alone. Keep at most one capture in flight and retain no pixels between calls.
 */
export function runBrowserPreviews(current: (runId: string) => PreviewTab | undefined) {
  let capturing = false;
  return async (runId: unknown, tabId: unknown): Promise<string | null> => {
    const id = developmentRunId(runId);
    if (!id || typeof tabId !== 'string' || capturing) return null;
    const tab = current(id);
    if (!tab || tab.id !== tabId) return null;
    const contents = tab.cdp.contents;
    const available = () => !tab.crashed && tab.load.error === undefined && !contents.isDestroyed() && !contents.isLoadingMainFrame();
    capturing = true;
    try {
      if (!available()) return null;
      const url = contents.getURL();
      let image = await contents.capturePage(undefined, { stayHidden: true });
      if (current(id) !== tab || !available() || contents.getURL() !== url || image.isEmpty()) return null;
      const { width, height } = image.getSize();
      const scale = 640 / Math.max(width, height);
      if (scale < 1) {
        image = image.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)),
          quality: 'good' });
      }
      return image.toJPEG(75).toString('base64') || null;
    } catch {
      // A hidden tab might not have painted yet. The next request can try again.
      return null;
    } finally {
      capturing = false;
    }
  };
}
