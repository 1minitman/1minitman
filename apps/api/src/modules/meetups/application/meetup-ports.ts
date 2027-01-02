import type {
  CoarsePoint,
  MeetupRefusal,
  MeetupWrite,
  RaisedEscalation,
  RaiseEscalationInput,
  RespondMeetupResult,
  RsvpAnswer,
} from '@1minitman/db';

export interface MeetupVenueRow {
  id: string;
  name: string;
  area: string | null;
  category: string;
  busyHoursNote: string | null;
  latitude: number;
  longitude: number;
}

export interface MeetupRow {
  id: string;
  kind: 'date' | 'group';
  title: string;
  costNote: string | null;
  createdBy: string;
  conversationId: string | null;
  groupId: string | null;
  venue: MeetupVenueRow;
  startsAt: string;
  endsAt: string;
  capacity: number | null;
  joinRule: string;
  status: string;
  shareWithTrusted: boolean;
  inviteExpiresAt: string | null;
  cancelledAt: string | null;
  cancelReasonCode: string | null;
}

export interface RsvpRow {
  userId: string;
  status: string;
  addedToCalendar: boolean;
  respondedAt: string | null;
}

export interface ProposalRow {
  id: string;
  proposedBy: string;
  startsAt: string;
  status: string;
  createdAt: string;
}

export interface CheckinRow {
  status: string;
  dueAt: string;
  respondBy: string;
  snoozeCount: number;
  respondedAt: string | null;
  response: string | null;
}

/** What the member reads of one meet-up under 0142's row security (0150's group rule). */
export interface MeetupDetailRow extends MeetupRow {
  /** The RSVPs the member may read (never one blocked with them, rule 19). */
  rsvps: RsvpRow[];
  goingCount: number;
  maybeCount: number;
  proposals: ProposalRow[];
  myCheckin: CheckinRow | null;
}

export interface CreateMeetupRequest {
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
  slotLimit: number | null;
}

/**
 * A meet-up written (P-1288, GAP-MOD13-16): a group event's pinned card is posted in the same
 * transaction, as its creator; null for a date.
 */
export interface CreatedMeetup {
  id: string;
  groupId: string | null;
  cardId: string | null;
}

/**
 * A group's post context for a group meet-up's card (P-1306, TRX-1080): the group's post rule and
 * the creator's active role, read as the group send reads them.
 */
export interface GroupPostContext {
  postRule: string;
  role: string;
}

/** A cancel written (P-1288, GAP-MOD12-42): whether a group event's card was unpinned with it. */
export interface CancelledMeetup {
  groupId: string | null;
  cardUnpinned: boolean;
}

/** Meet-up reads and 0154's writes, each in the member's own transaction. */
export interface MeetupsStore {
  /** `create_meetup()`; for a group event, its pinned card too, or neither. */
  create(memberId: string, input: CreateMeetupRequest): Promise<MeetupWrite<CreatedMeetup>>;
  /**
   * P-1306: the group's post rule and the member's active role, before a group meet-up is written;
   * null without an active membership the member can see (`create_meetup()` gives the answer).
   */
  groupPostContext(memberId: string, groupId: string): Promise<GroupPostContext | null>;
  /** Null: no such meet-up, or not one the member may read (404). */
  read(memberId: string, meetupId: string): Promise<MeetupRow | null>;
  detail(memberId: string, meetupId: string): Promise<MeetupDetailRow | null>;
  respond(
    memberId: string,
    meetupId: string,
    status: RsvpAnswer,
    addedToCalendar: boolean,
  ): Promise<MeetupWrite<RespondMeetupResult>>;
  propose(memberId: string, meetupId: string, startsAt: Date): Promise<MeetupWrite<string>>;
  /** `cancel_meetup()`; a group event's card is unpinned in the same transaction when it can be. */
  cancel(
    memberId: string,
    meetupId: string,
    note: string | null,
  ): Promise<MeetupWrite<CancelledMeetup>>;
  /** Rule 29: the open dates between the member and `otherId`, in the member's request. */
  /**
   * Rule 29: the pair's open dates cancelled; how many, and their ids (0366's
   * `meetup_pair_cancelled_now()`, in the same transaction) for their frames (P-1365).
   */
  cancelForPair(
    memberId: string,
    otherId: string,
  ): Promise<MeetupWrite<{ count: number; cancelled: string[] }>>;
  /** The member's own RSVP row and the proposal written, after a write (null when not readable). */
  rsvp(memberId: string, meetupId: string): Promise<RsvpRow | null>;
  proposal(memberId: string, proposalId: string): Promise<ProposalRow | null>;
  /**
   * 0161: the member's own check-in (rules 10, 12). P-1431 (0382, rule 11): in the same
   * transaction, `need_help` keeps `location` on it, snapped by the database; `ok` clears it. The
   * location never fails the answer.
   */
  answerCheckin(
    memberId: string,
    meetupId: string,
    response: 'ok' | 'need_help',
    location?: CoarsePoint | null,
  ): Promise<MeetupWrite<string>>;
  /** 0161; P-1431: keeps `location` on the check-in as the answer does. */
  snoozeCheckin(
    memberId: string,
    meetupId: string,
    location?: CoarsePoint | null,
  ): Promise<MeetupWrite<string>>;
  /** 0236 (rule 22): the member's private feedback, once, and its trust signal. */
  recordFeedback(
    memberId: string,
    meetupId: string,
    feeling: 'great' | 'ok' | 'noshow' | 'bad',
  ): Promise<MeetupWrite<void>>;
  /** The member's own check-in for a meet-up, read under row security. */
  checkin(memberId: string, meetupId: string): Promise<CheckinRow | null>;
  /** 0161 `raise_escalation()`, in the member's transaction: their own only. */
  /**
   * P-1431: a help press naming a meet-up keeps `location` on the member's check-in for it, in the
   * same transaction; the location never fails the press.
   */
  raise(
    input: RaiseEscalationInput,
    location?: CoarsePoint | null,
  ): Promise<MeetupWrite<RaisedEscalation>>;
}

export type { MeetupRefusal };
