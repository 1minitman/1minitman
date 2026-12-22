import type { AuditContext, Scope } from '../../admin-access';

// `/admin/v1` A18 group events and venues (MOD-13-API-10a, P-0849; plan §4.1 admin table; rules
// 25–27; TRX-026). Group events run under `groups.moderate` and venues under `venues.manage`,
// both scoped: an event or venue outside the admin's scopes is 404 (country and city, through the
// group's or the venue's city). Every write takes a reason and an Idempotency-Key and writes its
// audit event. The Places import (`POST /venues/import`) stays out until the owner's key
// (GAP-MOD13-30).

export const EVENTS_PERMISSION = 'groups.moderate';
export const VENUES_PERMISSION = 'venues.manage';

/** The acting admin: the audit context, the id and the scopes for the route's permission. */
export interface AdminActor {
  context: AuditContext;
  adminId: string;
  scopes: Scope[];
}

export interface AdminEventsQuery {
  when?: 'upcoming' | 'recent' | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
}

export interface AdminEventCancelInput {
  reason_code:
    | 'unsafe_or_not_allowed'
    | 'venue_unavailable'
    | 'group_asked'
    | 'group_removed'
    | 'member_cancelled'
    | 'other';
  note?: string | undefined;
}

export interface AdminVenuesQuery {
  q?: string | undefined;
  category?: string | undefined;
  city_id?: number | undefined;
  active?: boolean | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
}

export interface AdminVenueCreateInput {
  name: string;
  area?: string | undefined;
  city_id?: number | undefined;
  category: string;
  location: { latitude: number; longitude: number };
  busy_hours_note?: string | undefined;
  google_place_id?: string | undefined;
}

export interface AdminVenuePatchInput {
  name?: string | undefined;
  area?: string | null | undefined;
  city_id?: number | null | undefined;
  category?: string | undefined;
  location?: { latitude: number; longitude: number } | undefined;
  busy_hours_note?: string | null | undefined;
  is_active?: boolean | undefined;
}

/** What A18 does; each value is the contract's shape. */
export interface AdminEvents {
  /** Rule 25: group meet-ups only; a date never appears. */
  events(actor: AdminActor, query: AdminEventsQuery): Promise<unknown>;
  /**
   * Rule 26: `cancelled_by_kind = 'admin'`, the admin, a reason code and an optional note; its
   * proposals declined, live check-ins cancelled and shares revoked. 404 for a date or outside
   * the scopes; 409 once ended or cancelled. Members are told as GAP-MOD13-06 allows (P-0849).
   */
  cancelEvent(actor: AdminActor, id: string, input: AdminEventCancelInput): Promise<unknown>;
  venues(actor: AdminActor, query: AdminVenuesQuery): Promise<unknown>;
  venue(actor: AdminActor, id: string): Promise<AdminVenueView>;
  /** Rule 27: always a public place (no field says otherwise; the table's CHECK holds). */
  createVenue(actor: AdminActor, input: AdminVenueCreateInput): Promise<AdminVenueView>;
  /**
   * An edit names the version it read (`If-Match`): `expected` is the venue's `updated_at`
   * token; any other is 412 with nothing changed (P-0849).
   */
  updateVenue(
    actor: AdminActor,
    id: string,
    input: AdminVenuePatchInput,
    expected: string,
  ): Promise<AdminVenueView>;
}

/**
 * A venue as A18 shows it. Its `updated_at` (UTC, microseconds) is its version token, sent as the
 * `ETag`: venues have no version column, and `trg_venues_upd` stamps `updated_at` on every
 * UPDATE, so each edit changes the token (P-0849, no migration).
 */
export interface AdminVenueView {
  updated_at: string;
  [field: string]: unknown;
}
