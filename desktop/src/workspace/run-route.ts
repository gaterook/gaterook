// The browser and personal access belong to the conversation on screen: a chat, or one run of a task.
export function runOnPage(url: string): string {
  const [page, id = '', run = '', ...rest] = (URL.parse(url)?.hash.slice(1) ?? '').split('/');
  if (rest.length) return '';
  if (page === 'chat') return run ? '' : id;
  return page === 'task' && id ? run : '';
}

// The import of sign-ins also opens beside a conversation. Everything else about browsers has its page in Settings.
const importing = new Set(['profiles', 'sites', 'import', 'exclude', 'excludeSite', 'include', 'files']);
export function mayConfigure(url: string, action: string, hasRun: (id: string) => boolean): boolean {
  const run = runOnPage(url);
  return run ? importing.has(action) && hasRun(run) : URL.parse(url)?.hash === '#settings/browser';
}
