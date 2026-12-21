import type { AuditContext } from '../../admin-access';
import type { AdminTurnChange } from '../domain/spotlight';

// MOD-07-API-08 (P-0434): the A24 Spotlight screen's reads and changes. The route matches each
// city or turn against the admin's `spotlight.manage` scopes; outside every scope it answers 404,
// never 403 (MOD-01 rule 2).

export interface AdminSpotlightTurn {
  id: string;
  user_id: string;
  city_id: number | null;
  week_start: string;
  turn_no: number;
  position: number | null;
  is_priority: boolean;
  starts_at: string;
  ends_at: string;
  status: string;
  impressions: number;
  likes_received: number;
  /** P-0787: null once the account is deleted. */
  nickname: string | null;
  /** P-0787: the main photo signed for the console; both null without one. */
  photo: { url: string | null; url_expires_at: string | null };
}

/** What a scope is matched against: the city, and its country (the member's for no city). */
export interface SpotlightScopeTarget {
  country: string | null;
  city: string | null;
}

export type TurnChangeResult =
  { ok: true; turn: AdminSpotlightTurn } | { ok: false; code: 'not_found' | 'illegal_state' };

export interface SpotlightAdminStore {
  /** The city's scope target; null when there is no such city. */
  city(cityId: number): Promise<SpotlightScopeTarget | null>;
  list(weekStart: string, cityId: number): Promise<AdminSpotlightTurn[]>;
  /** The turn's scope target; null when there is no such turn. */
  turn(id: string): Promise<SpotlightScopeTarget | null>;
  /** `scheduled` → `skipped` / `cancelled` with its audit row, or the refusal. */
  change(context: AuditContext, id: string, change: AdminTurnChange): Promise<TurnChangeResult>;
}
