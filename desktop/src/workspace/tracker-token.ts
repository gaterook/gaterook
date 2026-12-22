/**
 * What a page may ask a token for, and the question that the person reads. The page never sees the token. The projects
 * of a Jira account are chosen from its list later, so only repositories have a name here.
 */
export function tokenRequest({ provider, host, scope, email }: Record<string, unknown>) {
  if (
    typeof host !== 'string' ||
    typeof scope !== 'string' ||
    typeof email !== 'string' ||
    !/^[a-zA-Z0-9._+@-]{0,254}$/.test(email) ||
    !(
      (provider === 'github' && host === 'github.com' && /^[\w., /-]{1,512}$/.test(scope)) ||
      (provider === 'jira' && /^[a-z0-9-]+\.atlassian\.net$/.test(host) && !scope)
    )
  )
    throw new Error('DENIED');
  const account = [host, email].filter(Boolean).join(' ');
  return {
    input: { provider, host, scope, email },
    question: `Enter a token to verify ${account}` + (scope && `\nRepositories: ${scope}`),
  };
}
