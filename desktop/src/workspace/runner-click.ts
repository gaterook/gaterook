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
    /** The guide and draft visible at the moment of Save. */
    instructions?: { scope: string; revision: string; text: string };
    /** A sign-in in the browser, and the account that gets a new credential. */
    signin?: boolean;
    account?: string;
    /** What the person decided about apps of this computer. */
    choice?: string;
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
    const { agentAction, agentId, trackerAction, trackerProvider, trackerId, excludeSite, unblockSite, runId } =
      button.dataset;
    const { web, importProfile, trustFolder, appAnswer, questionId, deleteRun, pageTab } = button.dataset;
    const { instructions, scope, revision } = button.dataset;
    if (instructions) {
      const editor = button.closest('dialog[open]')?.querySelector<HTMLTextAreaElement>('#repo-instructions:enabled');
      if (editor && runId !== undefined && scope && revision && event.detail < 2)
        this.pending = {
          event, method: 'instructions.save', id: instructions, run: runId,
          instructions: { scope, revision, text: editor.value },
        };
      return;
    }
    if (deleteRun) {
      // The second click of a double click still belongs to what opened the window.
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
    if (web === 'outside') {
      if (runId && pageTab) this.pending = { event, method: 'browser.outside', id: pageTab, run: runId };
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
    if (unblockSite) {
      // The button names the rule that it takes back.
      this.pending = { event, method: 'browser.unblock', id: unblockSite };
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
    if (method === 'browser.unblock') return args['domain'] === p.id;
    if (method === 'browser.outside') return args['tab'] === p.id && args['runId'] === p.run;
    if (method === 'computer.answer') return args['question'] === p.id && args['runId'] === p.run && args['choice'] === p.choice;
    if (method === 'integration.begin')
      return (
        args['provider'] === p.id &&
        (args['id'] ?? '') === p.account &&
        (p.signin ? args['method'] === 'signin' : !Object.hasOwn(args, 'method'))
      );
    if (!Object.hasOwn(args, 'id') || args['id'] !== p.id) return false;
    if (method === 'instructions.save')
      return !!p.instructions && args['run'] === p.run && args['scope'] === p.instructions.scope &&
        args['revision'] === p.instructions.revision && args['text'] === p.instructions.text;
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
