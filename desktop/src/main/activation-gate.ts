// Self-approval through the GUI: an agent with computer use, or UI automation of the same account, can click a decision
// the instant it shows. Main takes such an answer only once the question has been open for 700 ms.

export const ACTIVATION_DELAY_MS = 700;

export class ActivationGate {
  private readonly now: () => number;
  private readonly armedAt: number;

  /** `now` is monotonic (performance.now): changing the system clock can't shorten the delay. */
  constructor(now: () => number = () => performance.now()) {
    this.now = now;
    this.armedAt = now();
  }

  /** Whether the delay has passed since the question opened. */
  ready(): boolean {
    return this.now() - this.armedAt >= ACTIVATION_DELAY_MS;
  }
}
