import { Injectable, inject } from '@angular/core';
import { ApiClient } from './api-client';
import { Iso } from './types';

/** Tool calls of one route in a period: who asked, through which endpoint, what they reached. */
export interface RouteCalls {
  /** `teammate`: someone who uses an endpoint of this computer by remote access; `app`: everything else. */
  readonly caller: 'app' | 'teammate';
  /** The client the calls carry (`claude-desktop`, `codex`, `claude-ai`, `teammate`); null when their credential named none. */
  readonly client: string | null;
  /** A teammate's name or address, the label of their calls; null for every other caller. */
  readonly person: string | null;
  readonly endpoint: string;
  /** Null for the gateway's own tools, which reach no service. */
  readonly connection: string | null;
  /** Calls received in the period. */
  readonly calls: number;
  /** Of those, the calls that had to wait for a person's approval, whatever the person decided. */
  readonly held: number;
  /** Calls turned away: denied by a rule, rejected, expired while waiting, or no longer runnable as approved. */
  readonly refused: number;
  /** Calls that ended in an error. */
  readonly failed: number;
  readonly lastAt: Iso | null;
}

export interface RequestMapRoutes {
  readonly from: Iso;
  readonly to: Iso;
  /** Busiest first. */
  readonly routes: RouteCalls[];
}

/** `GET /api/request-map?from&to`: the calls of a period by route, at most 31 days at a time. */
@Injectable({ providedIn: 'root' })
export class RequestMapApi {
  private readonly api = inject(ApiClient);

  routes(from: Iso, to: Iso): Promise<RequestMapRoutes> {
    return this.api.get<RequestMapRoutes>('/api/request-map', { from, to });
  }
}
