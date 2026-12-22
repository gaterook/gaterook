/** A model that the account of an agent offers. */
export interface AgentModelOption {
  readonly id: string;
  readonly label: string;
  /** Absent or null when the provider supplies no shortlist. */
  readonly favorite?: boolean | null;
  readonly supportsUltra?: boolean | null;
  readonly supportsFast?: boolean | null;
}

const EFFORTS: readonly { readonly id: string; readonly label: string }[] = [
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
  { id: 'xhigh', label: 'Extra high' },
  { id: 'max', label: 'Max' },
];

/** The levels a task offers for every model. */
export const TASK_LEVELS: readonly string[] = EFFORTS.map(effort => effort.id);

export function effortLabel(effort: string | null): string {
  if (!effort) return 'Default';
  return EFFORTS.find((e) => e.id === effort)?.label ?? effort.charAt(0).toUpperCase() + effort.slice(1);
}
