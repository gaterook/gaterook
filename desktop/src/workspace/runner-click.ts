// Keep the actual DOM event in the isolated preload. Only a matching,
// synchronous call from that button's trusted click can spend it once.
const actions = new Set([
  'agent.connect',
  'agent.switch',
  'agent.cancel',
  'agent.disconnect',
  'agent.open',
  'agent.install',
  'agent.locate',
]);
export function isRunnerButton(method: string) {
  return actions.has(method);
}
export class RunnerClick {
  private pending?: {
    event: MouseEvent;
    method: string;
    id: string;
    scopes?: string[];
    profile?: string;
    run?: string;
    file?: string;
    name?: string;
    /** A sign-in in the browser, and the account that gets a new credential. */
    signin?: boolean;
    account?: string;
    /** What the person decided about apps of this computer. */
    choice?: string;
    /** The branch that the window named for each repository of a merge. */
    targets?: Record<string, string>;
    /** The window named the work that is lost with a deleted run. */
    unsaved?: boolean;
  };
  capture(event: MouseEvent) {
    this.pending = undefined;
    if (!event.isTrusted || event.button !== 0 || !navigator.userActivation?.isActive || !document.hasFocus())
      return;
    const anchor = event.target instanceof Element ? event.target.closest('a[data-external-link]') : null;
    if (anchor instanceof HTMLAnchorElement && anchor.isConnected) {
      const href = anchor.getAttribute('href') ?? '';
      if (href) {
        this.pending = { event, method: 'link.open', id: href };
        return;
      }
    }
    const button = event.target instanceof Element ? event.target.closest('button') : null;
    if (!(button instanceof HTMLButtonElement) || button.disabled || !button.isConnected) return;
    const { downloadTicket, downloadFile, downloadName } = button.dataset;
    if (downloadTicket && downloadFile) {
      this.pending = {
        event,
        method: 'issue.download',
        id: downloadTicket,
        file: downloadFile,
        name: downloadName ?? '',
      };
      return;
    }
    const { agentAction, agentId, trackerAction, trackerProvider, trackerId, excludeSite, allowSite, runId } =
      button.dataset;
    const { web, importProfile, trustFolder, appAnswer, questionId, mergeRun, deleteRun } = button.dataset;
    if (mergeRun) {
      // The window names each repository with its branch, so the click counts for exactly these. The second click of
      // a double click still belongs to what opened the window.
      const rows = button.closest('dialog[open]')?.querySelectorAll<HTMLElement>('#merge-targets [data-merge-folder]');
      const targets = Object.fromEntries(
        Array.from(rows ?? [], ({ dataset }) => [dataset.mergeFolder!, dataset.mergeTarget ?? '']),
      );
      if (event.detail < 2 && rows?.length === Object.keys(targets).length && rows.length)
        this.pending = { event, method: 'review.allow', id: mergeRun, targets };
      return;
    }
    if (deleteRun) {
      const question = button.closest('dialog[open]');
      if (question && event.detail < 2)
        this.pending = { event, method: 'run.delete', id: deleteRun, unsaved: !!question.querySelector('#unsaved-work') };
      return;
    }
    if (appAnswer) {
      // The answer counts for the question that names the apps and the reason, and only for the run it belongs to.
      if (questionId && runId && button.closest('#app-access'))
        this.pending = { event, method: 'computer.answer', id: questionId, run: runId, choice: appAnswer };
      return;
    }
    if (web === 'import') {
      this.pending = { event, method: 'browser.profiles', id: '' };
      return;
    }
    if (importProfile) {
      // The answer counts only under the list of sites that it copies.
      if (button.closest('dialog[open]')?.querySelector('#signin-review'))
        this.pending = { event, method: 'browser.import', id: importProfile };
      return;
    }
    if (excludeSite) {
      const dialog = button.closest('#signin-sites')?.closest('dialog[open]');
      const profile = dialog?.querySelector<HTMLSelectElement>('select#signin-profile:enabled')?.value;
      if (profile) this.pending = { event, method: 'browser.excludeSite', id: excludeSite, profile };
      return;
    }
    if (allowSite) {
      // The question names the site and the account, so the answer counts only there.
      if (runId && button.closest('dialog[open]'))
        this.pending = { event, method: 'browser.siteAllow', id: allowSite, run: runId };
      return;
    }
    if (trustFolder) {
      // The question shows where the folder is, so the answer counts only there. The second click of a double
      // click still belongs to what opened the question.
      if (event.detail < 2 && button.closest('dialog[open]')?.querySelector('#trust-place'))
        this.pending = { event, method: 'repository.trust', id: trustFolder };
      return;
    }
    if ((trackerAction === 'signin' || trackerAction === 'token') && trackerProvider) {
      const signin = trackerAction === 'signin';
      // A token counts only from the window where the person has entered it.
      if (!signin && !button.closest('dialog[open]')?.querySelector('input[type="password"]')) return;
      this.pending = { event, method: 'integration.begin', id: trackerProvider, signin, account: trackerId ?? '' };
      return;
    }
    if (trackerAction === 'confirm' && trackerId) {
      const review = button.closest('dialog[open]');
      if (!review) return;
      const scopes = Array.from(
        review.querySelectorAll<HTMLInputElement>('input[data-tracker-scope]:checked'),
        (input) => input.dataset.trackerScope!,
      );
      this.pending = { event, method: 'integration.result', id: trackerId, scopes };
      return;
    }
    if (!agentId || !agentAction || !isRunnerButton('agent.' + agentAction)) return;
    this.pending = { event, method: 'agent.' + agentAction, id: agentId };
  }
  take(method: string, input: unknown) {
    const p = this.pending;
    this.pending = undefined;
    if (!p || p.event.eventPhase === Event.NONE || p.method !== method || !input || typeof input !== 'object')
      return false;
    if (method === 'browser.profiles') return true;
    const args = input as Record<string, unknown>;
    if (method === 'link.open') return typeof args['url'] === 'string' && args['url'] === p.id;
    if (method === 'issue.download')
      return args['id'] === p.id && args['file'] === p.file && (args['name'] ?? '') === (p.name ?? '');
    if (method === 'browser.import') return args['profile'] === p.id;
    if (method === 'browser.excludeSite') return args['domain'] === p.id && args['profile'] === p.profile;
    if (method === 'browser.siteAllow') return args['origin'] === p.id && args['runId'] === p.run;
    if (method === 'computer.answer') return args['question'] === p.id && args['runId'] === p.run && args['choice'] === p.choice;
    if (method === 'integration.begin')
      return (
        args['provider'] === p.id &&
        (args['id'] ?? '') === p.account &&
        (p.signin ? args['method'] === 'signin' : !Object.hasOwn(args, 'method'))
      );
    if (!Object.hasOwn(args, 'id') || args['id'] !== p.id) return false;
    if (method === 'review.allow') {
      const shown = new Map<string, unknown>(Object.entries(p.targets ?? {}));
      const named = Object.entries(args['targets'] ?? {});
      return named.length > 0 && named.every(([folder, target]) => !!target && shown.get(folder) === target);
    }
    if (method === 'run.delete') return args['unsaved'] !== true || !!p.unsaved;
    if (method !== 'integration.result') return true;
    const scopes = args['scopes'];
    return (
      !!p.scopes?.length &&
      Array.isArray(scopes) &&
      scopes.length === p.scopes.length &&
      new Set(scopes).size === scopes.length &&
      p.scopes.every((s) => scopes.includes(s))
    );
  }
}
