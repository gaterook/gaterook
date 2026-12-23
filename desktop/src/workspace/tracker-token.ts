/**
 * What the page may send with a token. The person enters it in the window for the connection, and it goes on to the core
 * and nowhere else. The projects of a Jira account are chosen from its list later, so only repositories have a name here.
 * The ID names the connected account that gets the new token.
 */
export function tokenRequest({ id = '', provider, host, scope, email, token }: Record<string, unknown>) {
  if (
    typeof id !== 'string' ||
    typeof host !== 'string' ||
    typeof scope !== 'string' ||
    typeof email !== 'string' ||
    typeof token !== 'string' ||
    !/^[a-zA-Z0-9._+@-]{0,254}$/.test(email) ||
    !(
      (provider === 'github' && host === 'github.com' && /^[\w., /-]{1,512}$/.test(scope)) ||
      (provider === 'jira' && /^[a-z0-9-]+\.atlassian\.net$/.test(host) && !scope)
    )
  )
    throw new Error('DENIED');
  // Neither provider writes anything else into a token, so this one was not copied as a whole or by itself.
  if (!/^[!-~]{1,8192}$/.test(token)) throw new Error('INVALID_INPUT');
  return { id, provider, host, scope, email, token };
}
