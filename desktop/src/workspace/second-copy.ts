// A second copy of a development build. GateRook starts it for its agents, so that they can test GateRook itself and
// never touch the window in which they work. It has data of its own and stays behind the windows of the person.
import type { BrowserWindow, Rectangle, WebContents } from 'electron';
import type { Copy } from './computer.ts';

/** How the GateRook with this main file and this profile starts one. The person connects accounts there only once. */
export function secondCopy(main: string, home: string): Copy {
  return { arguments: [main], environment: { GW_DEV_HOME: home + '-2', GW_DEV_HOST: String(process.pid) } };
}

export interface StartedByHost {
  /** The process of the GateRook that has started this copy. */
  readonly host: number;
  /** The window that lay furthest back then. The helper adds it. */
  readonly above?: string;
}

/** Tells whether this is such a copy. No program that it starts itself hears of it. */
export function startedByHost(env: NodeJS.ProcessEnv): StartedByHost | undefined {
  const { GW_DEV_HOST: host, GW_DEV_ABOVE: above } = env;
  delete env['GW_DEV_HOST'];
  delete env['GW_DEV_ABOVE'];
  return Number(host) > 1 ? { host: Number(host), above } : undefined;
}

/** Ends this copy soon after its host, also when that one crashed. The next build then never meets an older copy. */
export function endWith(host: number, quit: () => void, every = 2000): void {
  const timer = setInterval(() => {
    try {
      process.kill(host, 0);
    } catch {
      clearInterval(timer);
      quit();
    }
  }, every);
  timer.unref();
}

/** Shows the window where it covers nothing that the person sees. */
export function openBehind(win: Pick<BrowserWindow, 'setBounds' | 'moveAbove' | 'showInactive'>, area: Rectangle, above?: string): void {
  win.setBounds(area);
  try {
    win.moveAbove(`window:${above}:0`);
  } catch {
    win.showInactive();
  }
}

/** The page takes a click only while it has the keyboard, and that stays with the person. What only they may decide is
 * checked by the window, which knows better. */
export async function takeClicks({ debugger: page }: Pick<WebContents, 'debugger'>): Promise<void> {
  page.attach();
  await page.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
}
