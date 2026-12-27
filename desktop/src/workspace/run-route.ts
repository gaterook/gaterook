// The browser and personal access belong to the conversation on screen: a chat, or one run of a task.
export function runOnPage(url: string): string {
  const [page, id = '', run = '', ...rest] = (URL.parse(url)?.hash.slice(1) ?? '').split('/');
  if (rest.length) return '';
  if (page === 'chat') return run ? '' : id;
  return page === 'task' && id ? run : '';
}

// The import of sign-ins and the blocked sites also open beside a conversation. Everything else about browsers has its
// page in Settings.
const beside = new Set(['profiles', 'sites', 'import', 'exclude', 'excludeSite', 'include', 'files', 'blocked', 'block', 'unblock']);
export function mayConfigure(url: string, action: string, hasRun: (id: string) => boolean): boolean {
  const run = runOnPage(url);
  return run ? beside.has(action) && hasRun(run) : URL.parse(url)?.hash === '#settings/browser';
}
