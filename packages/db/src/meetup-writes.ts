import { sql } from 'drizzle-orm';
import type { Tx } from './transactions';

// MOD-13-API-03 (P-0555; TRX-340): typed wrappers of migration 0154's meet-up write definers.
// Each runs as definer with the 0007 actor guard: the member API calls them in `withMemberTx`
// with the acting member as `actorId`, never a request value. Each wrapper runs in the caller's
// transaction, inside a savepoint, so a refusal comes back as a typed result and the caller's
// transaction stays usable. A guard refusal (a programming fault) is thrown as `MeetupGuardError`;
// anything unexpected is thrown as it came.

/** The SQLSTATE and message of a PostgreSQL error, through Drizzle's wrapper (`cause`). */
const pgError = (error: unknown): { code: string; message: string } | null => {
  for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
    const { code, message } = e as { code?: unknown; message?: unknown };
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
      return { code, message: typeof message === 'string' ? message : '' };
    }
  }
  return null;
};

/** The actor guard refused the call: never a member's input (the actor is the token's subject). */
export class MeetupGuardError extends Error {
  override readonly name = 'MeetupGuardError';
  constructor(
    readonly reason: 'actor_mismatch' | 'member_context_required' | 'actor_required',
    options?: { cause?: unknown },
  ) {
    super(`meet-up call refused: ${reason}`, options);
  }
}

/** Why 0154 refused a write; the member API maps each to its problem. */
export type MeetupRefusal =
  | 'invalid'
  | 'venue_not_usable'
  | 'time_in_past'
  | 'ends_before_start'
  | 'not_found'
  | 'permission'
  | 'restricted'
  | 'verification_required'
  | 'not_live'
  | 'open_invite'
  | 'not_open'
  | 'expired'
  | 'full'
  | 'not_blocked'
  | 'snooze_limit'
  | 'contact_limit'
  | 'duplicate_contact'
  | 'own_number'
  | 'not_due'
  | 'not_ended'
  | 'already_given'
  | 'conversation_limit';

const REFUSALS: Record<string, Record<string, MeetupRefusal>> = {
  '22023': {
    invalid: 'invalid',
    'venue not usable': 'venue_not_usable',
    'time in the past': 'time_in_past',
    'ends before it starts': 'ends_before_start',
    'own number': 'own_number',
  },
  P0002: { 'not found': 'not_found' },
  '42501': {
    permission: 'permission',
    restricted: 'restricted',
    'verification required': 'verification_required',
  },
  '55000': {
    'not live': 'not_live',
    'open invite': 'open_invite',
    'not open': 'not_open',
    expired: 'expired',
    full: 'full',
    'not blocked': 'not_blocked',
    'snooze limit': 'snooze_limit',
    'contact limit': 'contact_limit',
    'duplicate contact': 'duplicate_contact',
    'not due': 'not_due',
    'not ended': 'not_ended',
    'already given': 'already_given',
  },
  '53400': { 'conversation limit': 'conversation_limit' },
};

const GUARD: Record<string, MeetupGuardError['reason']> = {
  'actor mismatch': 'actor_mismatch',
  'member context required': 'member_context_required',
  'actor required': 'actor_required',
};

/** A refusal for 0154's own errors; throws the guard error; rethrows anything else. */
export const meetupRefusalOf = (error: unknown): MeetupRefusal => {
  const pg = pgError(error);
  if (pg?.code === '42501' && GUARD[pg.message]) {
    throw new MeetupGuardError(GUARD[pg.message]!, { cause: error });
  }
  const refusal = pg ? REFUSALS[pg.code]?.[pg.message] : undefined;
  if (refusal) return refusal;
  throw error;
};

export type MeetupWrite<T> = { ok: true; value: T } | { ok: false; refusal: MeetupRefusal };

const attempt = async <T>(tx: Tx, run: (savepoint: Tx) => Promise<T>): Promise<MeetupWrite<T>> => {
  try {
    return { ok: true, value: await tx.transaction((savepoint) => run(savepoint as Tx)) };
  } catch (error) {
    return { ok: false, refusal: meetupRefusalOf(error) };
  }
};

export interface CreateMeetupInput {
  actorId: string;
  kind: 'date' | 'group';
  title: string;
  costNote: string | null;
  venueId: string;
  startsAt: Date;
  endsAt: Date | null;
  conversationId: string | null;
  groupId: string | null;
  capacity: number | null;
  joinRule: 'any_member' | 'approve' | 'verified_only' | null;
  shareWithTrusted: boolean;
  /** The actor's conversation slots (MOD-08 rule 8); null is unlimited. */
  slotLimit: number | null;
}

/** `create_meetup(...)` (0154): the new meet-up's id. */
export const createMeetup = (tx: Tx, input: CreateMeetupInput): Promise<MeetupWrite<string>> =>
  attempt(tx, async (savepoint) => {
    const [row] = await savepoint.execute<{ id: string }>(sql`
      SELECT create_meetup(${input.actorId}::uuid, ${input.kind}::meetup_kind_t, ${input.title}::text,
                           ${input.costNote}::text, ${input.venueId}::uuid,
                           ${input.startsAt.toISOString()}::timestamptz,
                           ${input.endsAt ? input.endsAt.toISOString() : null}::timestamptz,
                           ${input.conversationId}::uuid, ${input.groupId}::uuid,
                           ${input.capacity}::int, ${input.joinRule}::meetup_join_rule_t,
                           ${input.shareWithTrusted}::boolean, ${input.slotLimit}::int)::text AS id`);
    return row!.id;
  });

export type RsvpAnswer = 'going' | 'maybe' | 'declined';

export interface RespondMeetupResult {
  rsvpStatus: string;
  meetupStatus: string;
}

/** `respond_meetup(...)` (0154): the answer as stored and the meet-up's status after it. */
export const respondMeetup = (
  tx: Tx,
  input: { actorId: string; meetupId: string; status: RsvpAnswer; addedToCalendar: boolean },
): Promise<MeetupWrite<RespondMeetupResult>> =>
  attempt(tx, async (savepoint) => {
    const [row] = await savepoint.execute<{ o_rsvp_status: string; o_meetup_status: string }>(sql`
      SELECT o_rsvp_status::text AS o_rsvp_status, o_meetup_status::text AS o_meetup_status
        FROM respond_meetup(${input.actorId}::uuid, ${input.meetupId}::uuid,
                            ${input.status}::rsvp_status_t, ${input.addedToCalendar}::boolean)`);
    return { rsvpStatus: row!.o_rsvp_status, meetupStatus: row!.o_meetup_status };
  });

/** `propose_meetup_time(...)` (0154): the new proposal's id. */
export const proposeMeetupTime = (
  tx: Tx,
  input: { actorId: string; meetupId: string; startsAt: Date },
): Promise<MeetupWrite<string>> =>
  attempt(tx, async (savepoint) => {
    const [row] = await savepoint.execute<{ id: string }>(sql`
      SELECT o_proposal_id::text AS id
        FROM propose_meetup_time(${input.actorId}::uuid, ${input.meetupId}::uuid,
                                 ${input.startsAt.toISOString()}::timestamptz)`);
    return row!.id;
  });

/** `cancel_meetup(...)` (0154): safe to repeat. */
export const cancelMeetup = (
  tx: Tx,
  input: { actorId: string; meetupId: string; note: string | null },
): Promise<MeetupWrite<void>> =>
  attempt(tx, async (savepoint) => {
    await savepoint.execute(sql`
      SELECT cancel_meetup(${input.actorId}::uuid, ${input.meetupId}::uuid, ${input.note}::text)`);
  });

/**
 * `cancel_meetups_for_pair(...)` (0154, rule 29): the open dates between the actor and `otherId`,
 * for MOD-09's block in the blocker's request. The number cancelled.
 */
export const cancelMeetupsForPair = (
  tx: Tx,
  input: { actorId: string; otherId: string },
): Promise<MeetupWrite<number>> =>
  attempt(tx, async (savepoint) => {
    const [row] = await savepoint.execute<{ n: number }>(sql`
      SELECT cancel_meetups_for_pair(${input.actorId}::uuid, ${input.otherId}::uuid) AS n`);
    return Number(row!.n);
  });

/** `record_meetup_feedback(...)` (0236, MOD-13 rule 22, P-0768): EV6 feedback and its signal. */
export const recordMeetupFeedback = (
  tx: Tx,
  input: { actorId: string; meetupId: string; feeling: 'great' | 'ok' | 'noshow' | 'bad' },
): Promise<MeetupWrite<void>> =>
  attempt(tx, async (savepoint) => {
    await savepoint.execute(sql`
      SELECT record_meetup_feedback(${input.actorId}::uuid, ${input.meetupId}::uuid, ${input.feeling}::text)`);
  });

/** `answer_checkin(...)` (0161, rules 10 and 12): the check-in's id. */
export const answerCheckin = (
  tx: Tx,
  input: { actorId: string; meetupId: string; response: 'ok' | 'need_help' },
): Promise<MeetupWrite<string>> =>
  attempt(tx, async (savepoint) => {
    const [row] = await savepoint.execute<{ id: string }>(sql`
      SELECT answer_checkin(${input.actorId}::uuid, ${input.meetupId}::uuid, ${input.response}::text)::text AS id`);
    return row!.id;
  });

/** `snooze_checkin(...)` (0161, rule 10): the check-in's id. */
export const snoozeCheckin = (
  tx: Tx,
  input: { actorId: string; meetupId: string },
): Promise<MeetupWrite<string>> =>
  attempt(tx, async (savepoint) => {
    const [row] = await savepoint.execute<{ id: string }>(sql`
      SELECT snooze_checkin(${input.actorId}::uuid, ${input.meetupId}::uuid)::text AS id`);
    return row!.id;
  });

/** A coarse point as the app sends it; the database snaps it (0382). */
export interface CoarsePoint {
  latitude: number;
  longitude: number;
}

/**
 * `set_checkin_coarse_location(...)` (0382, P-1431, rule 11): the actor's own check-in for the
 * meet-up holds this point, snapped to the 0.01-degree grid in the database; null clears it. False
 * when the actor has no check-in for the meet-up; `not_open` once it is answered ok or cancelled.
 */
export const setCheckinCoarseLocation = (
  tx: Tx,
  input: { actorId: string; meetupId: string; point: CoarsePoint | null },
): Promise<MeetupWrite<boolean>> =>
  attempt(tx, async (savepoint) => {
    const [row] = await savepoint.execute<{ written: boolean }>(sql`
      SELECT set_checkin_coarse_location(${input.actorId}::uuid, ${input.meetupId}::uuid,
               ${input.point?.latitude ?? null}::float8,
               ${input.point?.longitude ?? null}::float8) AS written`);
    return row!.written;
  });

export type EscalationKind =
  'missed_checkin' | 'need_help' | 'emergency_call' | 'urgent_report' | 'money_scam_pattern';

export interface RaiseEscalationInput {
  /** The member the escalation is about: from the member API, always the caller. */
  userId: string;
  kind: EscalationKind;
  reportId?: string | null;
  meetupId?: string | null;
  checkinId?: string | null;
  clientId?: string | null;
}

export interface RaisedEscalation {
  id: string;
  publicRef: string;
  status: string;
  /** False when a repeated client id or the member's open escalation took the call. */
  created: boolean;
}

/** `raise_escalation(...)` (0161): POST /v1/safety/help and `raiseEscalation()` for MOD-09, MOD-14. */
export const raiseEscalation = (
  tx: Tx,
  input: RaiseEscalationInput,
): Promise<MeetupWrite<RaisedEscalation>> =>
  attempt(tx, async (savepoint) => {
    const [row] = await savepoint.execute<{
      o_id: string;
      o_public_ref: string;
      o_status: string;
      o_created: boolean;
    }>(sql`
      SELECT o_id::text AS o_id, o_public_ref, o_status, o_created
        FROM raise_escalation(${input.userId}::uuid, ${input.kind}::escalation_kind_t,
                              ${input.reportId ?? null}::uuid, ${input.meetupId ?? null}::uuid,
                              ${input.checkinId ?? null}::uuid, ${input.clientId ?? null}::uuid)`);
    return {
      id: row!.o_id,
      publicRef: row!.o_public_ref,
      status: row!.o_status,
      created: row!.o_created,
    };
  });

export interface AddTrustedContactInput {
  actorId: string;
  name: string;
  /** E.164. Never logged (rule 28). */
  phone: string;
  channel: 'sms' | 'whatsapp';
  relationship: string | null;
}

/** `add_trusted_contact(...)` (0165, rules 13 and 14): the new contact's id. */
export const addTrustedContact = (
  tx: Tx,
  input: AddTrustedContactInput,
): Promise<MeetupWrite<string>> =>
  attempt(tx, async (savepoint) => {
    const [row] = await savepoint.execute<{ id: string }>(sql`
      SELECT add_trusted_contact(${input.actorId}::uuid, ${input.name}::text, ${input.phone}::e164,
                                 ${input.channel}::otp_channel_t, ${input.relationship}::text)::text AS id`);
    return row!.id;
  });

/** `remove_trusted_contact(...)` (0165, TRX-037): safe to repeat. */
export const removeTrustedContact = (
  tx: Tx,
  input: { actorId: string; contactId: string },
): Promise<MeetupWrite<void>> =>
  attempt(tx, async (savepoint) => {
    await savepoint.execute(sql`
      SELECT remove_trusted_contact(${input.actorId}::uuid, ${input.contactId}::uuid)`);
  });
