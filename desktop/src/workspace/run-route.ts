// The browser and personal access belong to the conversation on screen: a chat, or one run of a task.
export function runOnPage(url: string): string {
  const [page, id = '', run = '', ...rest] = (URL.parse(url)?.hash.slice(1) ?? '').split('/');
  if (rest.length) return '';
  if (page === 'chat') return run ? '' : id;
  return page === 'task' && id ? run : '';
}
