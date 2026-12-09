import { Decision, Env, Iso } from '../api/types';

/**
 * The events of `GET /api/events` (ARCHITECTURE.md §6) with the payloads the core publishes today
 * (approvals.internal.ApprovalTimers, audit.AuditWriter, connections.ConnectionTester, platform.IntegrityAlerts,
 * secrets.MasterKeyService, admin.settings.SettingsController). Events of steps not merged yet are typed by the
 * contract; unknown fields pass through.
 */
export interface GatewayEvents {
  'approval.requested': {
    readonly id: string;
    readonly endpoint: string;
    readonly connection: string | null;
    readonly env: Env;
    readonly tool: string;
    readonly summary: string | null;
    readonly commentPolicy: string;
    readonly expiresAt: Iso;
  };
  'approval.resolved': { readonly id: string; readonly status: string; readonly via: string | null };
  /** One audit row of a call (Live in Activity). Note: the label is `token` here, `tokenLabel` in the REST API. */
  'audit.call': {
    readonly id: number;
    readonly callId: string;
    readonly at: Iso;
    readonly phase: string;
    readonly decision: Decision;
    readonly tool: string;
    readonly connection: string | null;
    readonly env: Env | null;
    readonly client: string | null;
    readonly endpoint: string;
    readonly token: string | null;
    readonly durationMs: number | null;
    /** What the app sent: set on the call's received row only. */
    readonly requestBytes?: number | null;
    /** What went back to the app: set on its completed row. */
    readonly resultBytes?: number | null;
    readonly rule: string | null;
    readonly approvalId: string | null;
    readonly traceId: string | null;
  };
  'connection.health': {
    readonly name: string;
    readonly env: Env;
    readonly state: string;
    readonly latencyMs?: number;
    readonly message: string | null;
    readonly checkedAt: Iso;
  };
  'integrity.alert': { readonly kind: string; readonly id: string; readonly label: string; readonly detail: string };
  'master-key.rotation': { readonly state: string; readonly done: number; readonly total: number };
  'core.restart-required': { readonly port: number; readonly reason: string };
  'tunnel.state': { readonly state: string; readonly host?: string | null; readonly endpoint?: string | null };
  'oauth.consent.requested': { readonly id: string; readonly [key: string]: unknown };
  'oauth.consent.resolved': { readonly id: string; readonly decision?: string };
  /** A grant's token exchange, authenticated use or revocation changed the OAuth connection. */
  'oauth.grant.changed': { readonly id: string; readonly endpoint: string | null; readonly [key: string]: unknown };
  'notify.state': { readonly channel: string; readonly state: string; readonly [key: string]: unknown };
  /**
   * A desktop notification the core rendered (notifications.internal.DesktopNotices, ARCHITECTURE.md §7.4): Electron
   * main shows it as an OS notification while the window is in the background; in front, the window shows its own
   * toast (shell/desktop-notice-toasts.ts). Texts are the core's, already masked and cut.
   */
  'notify.desktop': {
    readonly kind: 'request' | 'summary' | 'team' | 'test';
    readonly id: string;
    readonly env?: Env;
    readonly prod?: boolean;
    readonly title: string;
    readonly subtitle?: string | null;
    readonly body?: string | null;
    readonly route?: string;
    readonly expiresAt?: Iso | null;
    readonly [key: string]: unknown;
  };
  'notify.resolved': { readonly id: string };
  'notify.link.updated': { readonly id: string; readonly [key: string]: unknown };
  /**
   * "Open in app" from Slack or Telegram (notifications.internal Slack/TelegramChannel): the path to show,
   * `/approvals/ap_…` or `/approvals`. Electron's main opens it itself; the window acts on it only in a browser.
   */
  'ui.open': { readonly path?: string };
  'plugin.state': { readonly id: string; readonly state: string; readonly [key: string]: unknown };
  /**
   * One of GateRook's connector modules moved a step in its installation: `queued`, `runtime` (the Java runtime it
   * runs on), `downloading`, `verifying`, `installing`, then `ready` or `failed` (`message` says why).
   */
  'module.state': {
    readonly id: string;
    readonly version: string;
    readonly step: string;
    readonly sizeBytes: number;
    readonly message?: string;
    readonly types?: readonly string[];
  };
  /**
   * The core accepted another list of GateRook's connector modules than it held: the pages that show the listed
   * modules (Add connection, Connectors › Catalog) read them again. `modules`: how many it lists now.
   */
  'module.list': { readonly modules: number };
  'mcp-server.state': { readonly name: string; readonly state: string; readonly [key: string]: unknown };
  /** A sign-in in the browser changed (`id`), or a stored server's sign-in did (`server`, `needs-sign-in`). */
  'mcp-server.sign-in': { readonly id?: string; readonly server: string; readonly state: string; readonly message?: string };
  /** A GateRook Teams sign-in moved on: `signed-in`, `failed`, `cancelled` or `expired` (docs/teams.md §3). */
  'team.sign-in': { readonly id: string; readonly state: string };
  /** A teammate asked the host to open access through this computer (an "ask me each time" share). */
  'team.window-request': { readonly grant: string; readonly share: string; readonly title: string; readonly person: string };
  /** What waits for the person changed at the Team Service (a request arrived, an invitation, a proxy role). */
  'team.inbox': Record<string, never>;
  /** What this computer received from teammates changed: an approval was taken, a share ended, a session opened. */
  'team.received': Record<string, never>;
  'clients.drift': { readonly client: string; readonly [key: string]: unknown };
  /**
   * A tracker connection changed (connected, token replaced, disconnected): read the connections again.
   * `reloadTicketFields` means the credential changed, so issue types and users for that connection are read once more.
   */
  'development.trackers': {
    readonly changed: boolean;
    readonly connectionId?: string;
    readonly reloadTicketFields?: boolean;
  };
  /** Agents or their accounts changed (a scan, an install, a sign-in); never what changed. */
  'development.agents': { readonly changed: boolean };
  /** A coding agent account's model catalog finished loading in the background. */
  'development.models': { readonly accountId: string };
  /** A tracker sign-in in the browser moved on: read the flow again. */
  'development.sign-in': { readonly flowId: string; readonly state: string };
  /** A run changed (at most every 250 ms): its state, what it waits for and its latest item; read `items?after=`. */
  'development.issue-status': { readonly connectionId: string; readonly key: string };
  /** A person changed a field of an issue in GateRook: read the issue and the lists that show it again. */
  'development.issue-changed': { readonly connectionId: string; readonly key: string; readonly field: string };
  'development.run': { readonly runId: string; readonly state: string; readonly waiting: string | null; readonly seq: number };
}

export type GatewayEventType = keyof GatewayEvents;
