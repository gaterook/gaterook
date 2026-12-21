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
  private pending?: { event: MouseEvent; method: string; id: string; scopes?: string[] };
  capture(event: MouseEvent) {
    this.pending = undefined;
    if (!event.isTrusted || event.button !== 0 || !navigator.userActivation?.isActive || !document.hasFocus())
      return;
    const button =
      event.target instanceof Element
        ? event.target.closest('button[data-agent-id][data-agent-action],button[data-tracker-action]')
        : null;
    if (!(button instanceof HTMLButtonElement) || button.disabled || !button.isConnected) return;
    const { agentAction, agentId, trackerAction, trackerProvider, trackerId } = button.dataset;
    if (trackerAction === 'signin' && trackerProvider) {
      this.pending = { event, method: 'integration.begin', id: trackerProvider };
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
    const args = input as Record<string, unknown>;
    if (method === 'integration.begin') return args['provider'] === p.id && args['method'] === 'signin';
    if (!Object.hasOwn(args, 'id') || args['id'] !== p.id) return false;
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
