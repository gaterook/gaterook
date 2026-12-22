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
