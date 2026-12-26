/** Where a person creates an Atlassian API token. */
export const TOKEN_PAGE = 'https://id.atlassian.com/manage-profile/security/api-tokens';

/**
 * No page gets a window of its own. The browser of the system opens for one link only, and its address comes from here,
 * so nothing that reaches the page can send a person or their data anywhere else.
 */
export const openLink =
  (open: (address: string) => Promise<unknown>) =>
  ({ url }: { url: string }) => {
    // Without a browser on this computer there is nothing to open.
    if (url === TOKEN_PAGE) open(TOKEN_PAGE).catch(() => {});
    return { action: 'deny' } as const;
  };

/** The longest address of a link. No text in Jira has room for a longer one. */
const LONGEST = 32768;

/** Accepts only absolute HTTP or HTTPS URLs without embedded credentials. */
export function validateExternalUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > LONGEST || !/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) return null;
    if (parsed.username || parsed.password) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/** Opens a validated HTTP or HTTPS link after a trusted click in the workspace. */
export function openExternalLink(open: (address: string) => Promise<unknown>) {
  return async (raw: unknown) => {
    const safe = validateExternalUrl(raw);
    if (!safe) throw new Error('INVALID_INPUT');
    await open(safe).catch(() => {});
    return safe;
  };
}

/** Produces a safe suggested filename for a native Save dialog. */
export function safeDownloadName(raw: unknown): string {
  if (typeof raw !== 'string') return 'attachment';
  const base = raw.split(/[/\\]/).pop() ?? '';
  const cleaned = base
    .replace(/[:*?"<>|\u0000-\u001f\u007f]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 200);
  return cleaned || 'attachment';
}
