// Notices of the system for work that goes on while the window is not in front, and the number on the icon of the app.
import { app, Notification, type BrowserWindow, type IpcMainEvent } from 'electron';
import { isAppPage } from '../main/app-protocol.ts';
import { Notices } from './notices.ts';

/** How often a page that nobody sees looks after its agents. Its own timers are slow then. */
const LOOK_MS = 3_000;

/** `mark` stands on the icon before the number. */
export function installNotices(win: BrowserWindow, hasRun: (id: string) => boolean, mark = ''): void {
  const page = win.webContents;
  const tell = (news: { look: true } | { open: string }) => {
    if (!win.isDestroyed() && isAppPage(page.getURL())) page.send('workspace:notices', news);
  };
  const notices = new Notices(
    {
      focused: () => win.isFocused(),
      show: ({ title, body }, pressed) => {
        const notice = new Notification({ title, body });
        notice.on('click', pressed);
        notice.show();
        return notice;
      },
      open: (run) => {
        if (win.isDestroyed()) return;
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
        tell({ open: run });
      },
      badge: (count) => {
        if (process.platform === 'darwin') app.dock?.setBadge([mark, count || ''].filter(Boolean).join(' '));
        // The task bar of Windows takes only a picture.
        else if (process.platform === 'linux') app.setBadgeCount(count);
      },
    },
    hasRun,
  );
  const heard = (listener: (input: unknown) => void) => (event: IpcMainEvent, input: unknown) => {
    if (event.senderFrame === page.mainFrame && isAppPage(page.getURL())) listener(input);
  };
  page.ipc.on('workspace:notice', heard((input) => notices.show(input)));
  page.ipc.on('workspace:waiting', heard((input) => notices.count(input)));
  win.on('focus', () => notices.clear());
  const look = setInterval(() => {
    if (!win.isDestroyed() && !win.isFocused()) tell({ look: true });
  }, LOOK_MS);
  win.once('closed', () => {
    clearInterval(look);
    notices.clear();
  });
}
