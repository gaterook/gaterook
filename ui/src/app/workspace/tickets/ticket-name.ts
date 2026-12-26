import type { Binding, Issue } from './tickets-store';

/** A ticket as a text names it. Whether there is such a ticket is another question. */
export interface TicketName {
  /** The account that shows its project or repository. */
  readonly account: string;
  readonly scope: string;
  readonly key: string;
  readonly url: string;
}

const JIRA = /^([A-Z][A-Z0-9_]{1,63})-[1-9][0-9]{0,19}$/;
const GITHUB = /^([\w.-]+(?:\/[\w.-]+)?)#([1-9][0-9]{0,19})$/;
const GITHUB_PATH = /^\/([\w.-]+\/[\w.-]+)\/issues\/([1-9][0-9]{0,19})\/?$/;

/** The address of an issue in its tracker, which people paste to find it. */
export function issueURL(
  issue: Pick<Issue, 'id' | 'source' | 'scope' | 'key'>,
  bindings: readonly Binding[],
) {
  if (issue.source === 'github')
    return 'https://github.com/' + issue.scope + '/issues/' + issue.key.split('#').at(-1);
  const host = bindings.find((b) => issue.id.startsWith(b.id + '.'))?.host;
  return host ? 'https://' + host + '/browse/' + issue.key : '';
}

/** The key in an address of Jira. The board of a project shows the chosen ticket beside it. */
function keyIn({ pathname, searchParams }: URL) {
  const chosen = searchParams.get('selectedIssue') ?? '';
  if (JIRA.test(chosen)) return chosen;
  const parts = pathname.split('/');
  return (
    parts.find((part, i) => ['browse', 'issues'].includes(parts[i - 1]) && JIRA.test(part)) ?? ''
  );
}

/** The key of the ticket that an address of a connected Jira site leads to. */
export function keyAt(href: string, bindings: readonly Binding[]) {
  const url = new URL(href);
  const known = bindings.some((b) => b.provider === 'jira' && b.host.toLowerCase() === url.host);
  return known ? keyIn(url) : '';
}

/**
 * The tickets that a text stands for with a key or an address and nothing else. They are in the chosen projects and
 * repositories. Two accounts can have a project with the same key.
 */
export function ticketNames(text: string, bindings: readonly Binding[]): TicketName[] {
  const word = text.trim();
  const address = word.startsWith('https://') && URL.canParse(word) ? new URL(word) : undefined;
  if (address?.username || address?.password) return [];
  const host = address?.hostname;
  return bindings.flatMap(({ id: account, provider, host: site, scopes }) => {
    if (host && host !== site.toLowerCase()) return [];
    if (provider === 'jira') {
      const key = address ? keyIn(address) : word.toUpperCase();
      const scope = JIRA.exec(key)?.[1] ?? '';
      if (!scopes.includes(scope)) return [];
      return { account, scope, key, url: `https://${site}/browse/${key}` };
    }
    const [, repository, number] = (address
      ? GITHUB_PATH.exec(address.pathname)
      : GITHUB.exec(word)) ?? ['', '', ''];
    return scopes
      .filter((scope) =>
        [scope, scope.split('/')[1]].some((n) => n.toLowerCase() === repository.toLowerCase()),
      )
      .map((scope) => ({
        account,
        scope,
        key: scope.split('/')[1] + '#' + number,
        url: `https://github.com/${scope}/issues/${number}`,
      }));
  });
}
