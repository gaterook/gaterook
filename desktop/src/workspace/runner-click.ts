// Keep the actual DOM event in the isolated preload. Only a matching,
// synchronous call from that button's trusted click can spend it once.
const actions = new Set([
  'agent.connect',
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
  private pending?: { event: MouseEvent; method: string; id: string };
  capture(event: MouseEvent) {
    this.pending = undefined;
    if (!event.isTrusted || event.button !== 0 || !navigator.userActivation?.isActive || !document.hasFocus())
      return;
    const button =
      event.target instanceof Element
        ? event.target.closest('button[data-agent-id][data-agent-action]')
        : null;
    if (!(button instanceof HTMLButtonElement) || button.disabled || !button.isConnected) return;
    const { agentAction, agentId } = button.dataset;
    if (!agentId || !agentAction || !isRunnerButton('agent.' + agentAction)) return;
    this.pending = { event, method: 'agent.' + agentAction, id: agentId };
  }
  take(method: string, input: unknown) {
    const p = this.pending;
    this.pending = undefined;
    return (
      !!p &&
      p.event.eventPhase !== Event.NONE &&
      p.method === method &&
      !!input &&
      typeof input === 'object' &&
      Object.hasOwn(input, 'id') &&
      (input as { id: unknown }).id === p.id
    );
  }
}
