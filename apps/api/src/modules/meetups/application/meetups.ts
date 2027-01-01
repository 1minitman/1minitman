import type { EntitlementResolver } from '@1minitman/entitlements';
import type { CoarsePoint, MeetupRefusal, RaiseEscalationInput, RsvpAnswer } from '@1minitman/db';
import { ProblemError } from '../../../platform/errors';
import { assertMayPost } from '../../groups';
import type {
  CheckinRow,
  MeetupDetailRow,
  MeetupRow,
  MeetupsStore,
  ProposalRow,
  RsvpRow,
} from './meetup-ports';

// Meet-ups: create, read, answer, suggest a time, cancel (MOD-13-API-03, P-0555; plan §4.1,
// rules 1–8 and 29; TRX-340). Every write is one call of migration 0154's definers, which re-check
// everything under a lock; this layer reads the slot entitlement and maps their refusals to the
// contract's problems. Reads run under 0142's row security (0150's group rule), so a meet-up the
// member may not read is a 404, never a hint that it exists. A group event's pinned card (MOD-12's
// D13 slot) is posted with the meet-up and unpinned with its cancel, in the same transaction
// (P-1288; GAP-MOD13-16, GAP-MOD12-42); its frames go after the commit. The card is a post into
// the room, so its owner or admin creator needs `groups.post` in every group, by the send's own
// check (DEC-031; P-1304, P-1306).

export interface MeetupsDeps {
  store: MeetupsStore;
  entitlements: EntitlementResolver;
  /**
   * After an escalation is created (not merged into an open one) and has committed: the desk's
   * notice and `escalation.created` (MOD-13-API-09, P-0587). Absent, nothing is announced; it
   * never fails the member's request.
   */
  escalationRaised?: (escalationId: string) => Promise<void>;
  /**
   * P-1288: the group's frames after a card is posted (`group.message.new`) or unpinned
   * (`group.updated`) and the write has committed. Absent, no frame goes (clients refetch); a
   * failure never fails the member's request.
   */
  groupCards?: {
    posted(actorId: string, groupId: string, messageId: string): Promise<void>;
    unpinned(actorId: string, groupId: string): Promise<void>;
  };
  /**
   * P-1365 (GAP-MOD13-11): `meetup.updated` after a write that changed the meet-up's status has
   * committed; never for one that left it as it was. Absent, no frame goes; a failure never fails
   * the member's request.
   */
  updated?: (actorId: string, meetupId: string, status: string) => Promise<void>;
}

export interface CreateMeetupBody {
  kind: 'date' | 'group';
  title: string;
  cost_note?: string | undefined;
  venue_id: string;
  starts_at: string;
  ends_at?: string | undefined;
  conversation_id?: string | undefined;
  group_id?: string | undefined;
  capacity?: number | undefined;
  join_rule?: 'any_member' | 'approve' | 'verified_only' | undefined;
  share_with_trusted: boolean;
}

const field = (path: string, message: string) =>
  new ProblemError('validation', {
    detail: message,
    errors: [{ path, code: 'not_allowed', message }],
  });

/** 0154's refusals as the contract's problems. */
export const problemFor = (refusal: MeetupRefusal): ProblemError => {
  switch (refusal) {
    case 'venue_not_usable':
      return field('venue_id', 'The venue is not an active public place (rule 1).');
    case 'time_in_past':
      return field('starts_at', 'The time has passed.');
    case 'ends_before_start':
      return field('ends_at', 'A meet-up ends after it starts (rule 4).');
    case 'invalid':
      return new ProblemError('validation', { detail: 'The request does not fit this meet-up.' });
    case 'not_found':
      return new ProblemError('not_found');
    case 'permission':
      return new ProblemError('permission');
    case 'restricted':
      return new ProblemError('restricted');
    case 'verification_required':
      return new ProblemError('verification_required');
    case 'expired':
      return new ProblemError('expired');
    case 'not_live':
      return new ProblemError('illegal_state', { detail: 'The conversation is not open.' });
    case 'open_invite':
      return new ProblemError('illegal_state', {
        detail: 'This conversation already has an open invite.',
      });
    case 'full':
      return new ProblemError('illegal_state', { detail: 'The event is full.' });
    case 'conversation_limit':
      return new ProblemError('illegal_state', {
        detail: 'A new conversation needs a free conversation slot.',
      });
    case 'not_open':
      return new ProblemError('illegal_state', { detail: 'The meet-up is not open.' });
    case 'not_due':
      return new ProblemError('illegal_state', { detail: 'The check-in is not due yet.' });
    case 'not_ended':
      return new ProblemError('illegal_state', { detail: 'The meet-up has not ended yet.' });
    case 'already_given':
      return new ProblemError('illegal_state', { detail: 'Feedback was already given.' });
    case 'contact_limit':
      return new ProblemError('illegal_state', {
        detail: 'You already have the most trusted contacts allowed.',
      });
    case 'duplicate_contact':
      return new ProblemError('illegal_state', { detail: 'This number is already a contact.' });
    case 'own_number':
      return new ProblemError('validation', {
        detail: 'A trusted contact cannot be your own number.',
        errors: [{ path: 'phone', code: 'self', message: 'Your own number' }],
      });
    case 'snooze_limit':
      return new ProblemError('illegal_state', {
        detail: 'No snoozes are left for this check-in.',
      });
    case 'not_blocked':
      return new ProblemError('illegal_state', {
        detail: 'The two members are not a blocked pair.',
      });
  }
};

/**
 * P-1033 (TRX-809): whether someone added a date to their calendar, and when they answered, are
 * their own record (MOD-13 rule 7): another viewer gets `false` and `null` (the contract keeps the
 * fields non-null booleans, so `false` is what "not yours to see" reads as).
 */
const rsvpView = (r: RsvpRow, viewer: string) => {
  const own = r.userId === viewer;
  return {
    user_id: r.userId,
    status: r.status,
    added_to_calendar: own ? r.addedToCalendar : false,
    responded_at: own ? r.respondedAt : null,
  };
};

const proposalView = (p: ProposalRow) => ({
  id: p.id,
  proposed_by: p.proposedBy,
  starts_at: p.startsAt,
  status: p.status,
  created_at: p.createdAt,
});

const checkinView = (c: CheckinRow) => ({
  status: c.status,
  due_at: c.dueAt,
  respond_by: c.respondBy,
  snooze_count: c.snoozeCount,
  responded_at: c.respondedAt,
  response: c.response,
});

/**
 * P-1033 (TRX-809): `share_with_trusted` is the creator's own safety choice (DB-06 rule 1); anyone
 * else gets `false`.
 */
export const meetupView = (m: MeetupRow, viewer: string) => ({
  id: m.id,
  kind: m.kind,
  title: m.title,
  cost_note: m.costNote,
  created_by: m.createdBy,
  conversation_id: m.conversationId,
  group_id: m.groupId,
  venue: {
    id: m.venue.id,
    name: m.venue.name,
    area: m.venue.area,
    category: m.venue.category,
    busy_hours_note: m.venue.busyHoursNote,
    location: { latitude: m.venue.latitude, longitude: m.venue.longitude },
  },
  starts_at: m.startsAt,
  ends_at: m.endsAt,
  capacity: m.capacity,
  join_rule: m.joinRule,
  status: m.status,
  share_with_trusted: m.createdBy === viewer ? m.shareWithTrusted : false,
  invite_expires_at: m.inviteExpiresAt,
  cancelled_at: m.cancelledAt,
  cancel_reason_code: m.cancelReasonCode,
});

/**
 * EV4 and D13: a date lists both RSVPs; a group event gives the counts and the caller's own RSVP
 * only (the contract), never who else is going.
 */
export const detailView = (d: MeetupDetailRow, memberId: string) => {
  const mine = d.rsvps.find((r) => r.userId === memberId) ?? null;
  return {
    ...meetupView(d, memberId),
    rsvps: d.kind === 'date' ? d.rsvps.map((r) => rsvpView(r, memberId)) : [],
    going_count: d.goingCount,
    maybe_count: d.maybeCount,
    my_rsvp: mine ? rsvpView(mine, memberId) : null,
    proposals: d.proposals.map(proposalView),
    my_checkin: d.myCheckin ? checkinView(d.myCheckin) : null,
  };
};

export const createMeetups = (deps: MeetupsDeps) => {
  /** The status the member reads now, or null when they read none (the write then refuses). */
  const statusNow = async (memberId: string, meetupId: string) =>
    deps.updated ? ((await deps.store.read(memberId, meetupId))?.status ?? null) : null;

  /** P-1365: the frame when the status moved, after the commit; best effort. */
  const changed = async (
    memberId: string,
    meetupId: string,
    before: string | null,
    after: string,
  ) => {
    if (!deps.updated || before === after) return;
    try {
      await deps.updated(memberId, meetupId, after);
    } catch {
      // Best effort (P-1365): a frame never fails the request.
    }
  };

  const read = async (memberId: string, meetupId: string) => {
    const row = await deps.store.read(memberId, meetupId);
    if (!row) throw new ProblemError('not_found');
    return row;
  };

  /** POST /v1/meetups (rules 1–5, 8): the new meet-up. */
  const create = async (memberId: string, body: CreateMeetupBody) => {
    if (body.kind === 'group' && body.group_id) {
      // DEC-031 (P-1306, TRX-1080): the card is a post into the room, so its creator passes the
      // send's own check (MOD-12 rule 10, P-1304): an owner or admin without groups.post gets 403
      // `entitlement` (upsell D15) in every group, before anything is written. Only the owner or
      // an admin may create (rule 3), so a plain member, or a caller without an active
      // membership, gets `create_meetup()`'s answer as before.
      const context = await deps.store.groupPostContext(memberId, body.group_id);
      if (context && context.role !== 'member') {
        await assertMayPost(deps.entitlements, memberId, context);
      }
    }
    // MOD-08 rule 8: a date that opens a thread for the member takes a slot; Gold (null) is
    // unlimited. Group events take none.
    let slotLimit: number | null = null;
    if (body.kind === 'date') {
      const resolved = await deps.entitlements.resolve(memberId);
      const slots = (resolved?.entitlements ?? {})['chat.open_conversations'];
      slotLimit = typeof slots === 'number' ? slots : null;
    }
    const written = await deps.store.create(memberId, {
      kind: body.kind,
      title: body.title,
      costNote: body.cost_note ?? null,
      venueId: body.venue_id,
      startsAt: new Date(body.starts_at),
      endsAt: body.ends_at ? new Date(body.ends_at) : null,
      conversationId: body.conversation_id ?? null,
      groupId: body.group_id ?? null,
      capacity: body.capacity ?? null,
      joinRule: body.join_rule ?? null,
      shareWithTrusted: body.share_with_trusted,
      slotLimit,
    });
    if (!written.ok) throw problemFor(written.refusal);
    const { id, groupId, cardId } = written.value;
    if (groupId && cardId) {
      await deps.groupCards?.posted(memberId, groupId, cardId).catch(() => {});
    }
    return meetupView(await read(memberId, id), memberId);
  };

  /** GET /v1/meetups/{id}. */
  const detail = async (memberId: string, meetupId: string) => {
    const row = await deps.store.detail(memberId, meetupId);
    if (!row) throw new ProblemError('not_found');
    return detailView(row, memberId);
  };

  /** POST /v1/meetups/{id}/rsvp (rules 5–8). */
  const respond = async (
    memberId: string,
    meetupId: string,
    body: { status: RsvpAnswer; added_to_calendar: boolean },
  ) => {
    const before = await statusNow(memberId, meetupId);
    const written = await deps.store.respond(
      memberId,
      meetupId,
      body.status,
      body.added_to_calendar,
    );
    if (!written.ok) throw problemFor(written.refusal);
    await changed(memberId, meetupId, before, written.value.meetupStatus);
    const rsvp = await deps.store.rsvp(memberId, meetupId);
    if (!rsvp) throw new ProblemError('not_found');
    return { rsvp: rsvpView(rsvp, memberId), meetup_status: written.value.meetupStatus };
  };

  /** POST /v1/meetups/{id}/proposals (rule 6). */
  const propose = async (memberId: string, meetupId: string, body: { starts_at: string }) => {
    const before = await statusNow(memberId, meetupId);
    const written = await deps.store.propose(memberId, meetupId, new Date(body.starts_at));
    if (!written.ok) throw problemFor(written.refusal);
    const proposal = await deps.store.proposal(memberId, written.value);
    if (!proposal) throw new ProblemError('not_found');
    const meetup = await read(memberId, meetupId);
    await changed(memberId, meetupId, before, meetup.status);
    return { proposal: proposalView(proposal), meetup_status: meetup.status };
  };

  /** POST /v1/meetups/{id}/cancel: safe to repeat. */
  const cancel = async (
    memberId: string,
    meetupId: string,
    body: { reason?: string | undefined },
  ) => {
    const before = await statusNow(memberId, meetupId);
    const written = await deps.store.cancel(memberId, meetupId, body.reason ?? null);
    if (!written.ok) throw problemFor(written.refusal);
    const { groupId, cardUnpinned } = written.value;
    if (groupId && cardUnpinned) {
      await deps.groupCards?.unpinned(memberId, groupId).catch(() => {});
    }
    const after = await read(memberId, meetupId);
    await changed(memberId, meetupId, before, after.status);
    return meetupView(after, memberId);
  };

  /**
   * Rule 29 (`cancelMeetupsForPair`): MOD-09's block calls this in the blocker's request, with the
   * blocker as `memberId`; the number of dates cancelled.
   */
  const cancelMeetupsForPair = async (memberId: string, otherId: string) => {
    const written = await deps.store.cancelForPair(memberId, otherId);
    if (!written.ok) throw problemFor(written.refusal);
    // P-1365: each date this cancelled, to whoever can still read it (after a block, its creator).
    for (const meetupId of written.value.cancelled) {
      try {
        await deps.updated?.(memberId, meetupId, 'cancelled');
      } catch {
        // Best effort (P-1365): a frame never fails the request.
      }
    }
    return written.value.count;
  };

  const ownCheckin = async (memberId: string, meetupId: string) => {
    const row = await deps.store.checkin(memberId, meetupId);
    if (!row) throw new ProblemError('not_found');
    return checkinView(row);
  };

  /** POST /v1/meetups/{id}/checkin (rules 10, 12): once; need_help escalates at once. */
  const answerCheckin = async (
    memberId: string,
    meetupId: string,
    body: { response: 'ok' | 'need_help'; coarse_location?: CoarsePoint | undefined },
  ) => {
    const written = await deps.store.answerCheckin(
      memberId,
      meetupId,
      body.response,
      body.coarse_location ?? null,
    );
    if (!written.ok) throw problemFor(written.refusal);
    return ownCheckin(memberId, meetupId);
  };

  /**
   * POST /v1/meetups/{id}/feedback (EV6, rule 22): private, once, after the end. `noshow` and
   * `bad` become a trust signal against the other member of a date meet-up (0236); a group
   * meet-up's names no one (GAP-MOD13-28). One report never restricts anyone: signals only feed
   * the weighted trust score, and a no-show needs no check-in to back it for now (GAP-MOD13-29).
   */
  const feedback = async (
    memberId: string,
    meetupId: string,
    body: { feeling: 'great' | 'ok' | 'noshow' | 'bad' },
  ) => {
    const written = await deps.store.recordFeedback(memberId, meetupId, body.feeling);
    if (!written.ok) throw problemFor(written.refusal);
  };

  /** POST /v1/meetups/{id}/checkin/snooze (rule 10). */
  const snoozeCheckin = async (
    memberId: string,
    meetupId: string,
    body?: { coarse_location?: CoarsePoint | undefined },
  ) => {
    const written = await deps.store.snoozeCheckin(
      memberId,
      meetupId,
      body?.coarse_location ?? null,
    );
    if (!written.ok) throw problemFor(written.refusal);
    return ownCheckin(memberId, meetupId);
  };

  /**
   * POST /v1/safety/help (rule 12): never refused for load. No rate limit is consulted and the
   * route is exempt from read-only mode; a repeated `client_id`, or a press while the member's
   * escalation of that kind is open, returns that escalation (0141, 0161).
   */
  /** The desk hears of a new escalation; a failure is the announcer's to log, never the member's. */
  const announce = async (escalationId: string) => {
    await deps.escalationRaised?.(escalationId).catch(() => {});
  };

  const help = async (
    memberId: string,
    body: {
      kind: 'need_help' | 'emergency_call';
      meetup_id?: string | undefined;
      client_id: string;
      coarse_location?: CoarsePoint | undefined;
    },
  ) => {
    const raised = await deps.store.raise(
      {
        userId: memberId,
        kind: body.kind,
        meetupId: body.meetup_id ?? null,
        clientId: body.client_id,
      },
      body.coarse_location ?? null,
    );
    if (!raised.ok) throw problemFor(raised.refusal);
    if (raised.value.created) await announce(raised.value.id);
    return { public_ref: raised.value.publicRef, status: raised.value.status };
  };

  /**
   * `raiseEscalation()` (MOD-13 plan §2) for MOD-09 and MOD-14 in a member's request: the member's
   * own escalation (the definer refuses any other); the escalation as written or merged.
   */
  const raiseEscalation = async (input: RaiseEscalationInput) => {
    const raised = await deps.store.raise(input);
    if (!raised.ok) throw problemFor(raised.refusal);
    if (raised.value.created) await announce(raised.value.id);
    return raised.value;
  };

  return {
    create,
    detail,
    respond,
    propose,
    cancel,
    cancelMeetupsForPair,
    answerCheckin,
    snoozeCheckin,
    feedback,
    help,
    raiseEscalation,
  };
};

export type Meetups = ReturnType<typeof createMeetups>;
