// The icon of a site, for its name in the conversation. The page itself loads and draws it, so the same rules decide where
// it may come from as for every other picture of the page. Only the pixels of a small square leave it.
import type { WebContents } from 'electron';

const SIDE = 32;
/** A world beside the scripts of the page, where they change nothing. */
const WORLD = 103;
const MOST = 20_000;

const draw = (address: string) => `new Promise((done) => {
  const image = new Image();
  const end = (value) => { clearTimeout(timer); done(value); };
  const timer = setTimeout(() => end(''), 5000);
  image.crossOrigin = 'anonymous';
  image.onerror = () => end('');
  image.onload = () => {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = ${SIDE};
      canvas.getContext('2d').drawImage(image, 0, 0, ${SIDE}, ${SIDE});
      end(canvas.toDataURL('image/png'));
    } catch { end(''); }
  };
  image.src = ${JSON.stringify(address)};
})`;

/** Decodes a picture and writes it anew, with the length of its sides. */
export type Redraw = (picture: string) => { readonly width: number; readonly height: number; readonly picture: string };

/** What a page answers counts only as a picture. Nothing else that it may hold gets any further. */
export function readIcon(answer: unknown, redraw: Redraw): string {
  if (typeof answer !== 'string' || answer.length > MOST || !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(answer)) return '';
  const { width, height, picture } = redraw(answer);
  return width === SIDE && height === SIDE ? picture : '';
}

/** The first icon that the page can load, out of those that it names. */
export async function siteIcon(
  page: Pick<WebContents, 'executeJavaScriptInIsolatedWorld'>,
  addresses: readonly string[],
  redraw: Redraw,
): Promise<string> {
  for (const address of addresses.slice(0, 4)) {
    if (address.length > 100_000 || !/^(https?|data):/i.test(address)) continue;
    const answer: unknown = await page.executeJavaScriptInIsolatedWorld(WORLD, [{ code: draw(address) }]).catch(() => '');
    const icon = readIcon(answer, redraw);
    if (icon) return icon;
  }
  return '';
}
