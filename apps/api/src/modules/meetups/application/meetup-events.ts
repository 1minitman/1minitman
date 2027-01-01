import { errorLabel, type Logger } from '../../../platform/logger';

// P-1365 (TRX-1140, GAP-MOD13-11; TRX-034): `meetup.updated {meetup_id, status}` and
// `trusted_contact.updated {id, status}`, after the change has committed. A frame never tells
// anyone more than their own read would (coordinator, 31 Dec 2026): a meet-up's frame goes only to
// the members `meetup_update_audience()` (0366) returns, those `meetup_visible_to()` still shows it
// to; a contact's frame only to the member whose contact it is. Best effort: a failure is logged
// and never fails the member's request. The audience is used here and never returned to a client.

export interface MeetupEventsStore {
  /**
   * The member ids a meet-up's frame goes to: in `actorId`'s member context (they must be a party
   * to the meet-up), or with none for the console (`actorId` null).
   */
  audience(actorId: string | null, meetupId: string): Promise<string[]>;
}

/** A frame for one member's channel (the gateway's `publishToUser`). */
export type MemberPublish = (
  userId: string,
  frame: { type: string; data: Record<string, unknown> },
) => Promise<unknown>;

export interface MeetupEvents {
  /** `meetup.updated` to each member who can still read the meet-up. */
  meetupUpdated(actorId: string | null, meetupId: string, status: string): Promise<void>;
  /** `trusted_contact.updated` to the contact's member. */
  trustedContactUpdated(memberId: string, contactId: string, status: string): Promise<void>;
}

export const createMeetupEvents = (deps: {
  store: MeetupEventsStore;
  publish: MemberPublish;
  logger: Logger;
}): MeetupEvents => ({
  meetupUpdated: async (actorId, meetupId, status) => {
    let audience: string[];
    try {
      audience = await deps.store.audience(actorId, meetupId);
    } catch (error) {
      deps.logger.warn('meetup.updated audience not read', {
        meetup_id: meetupId,
        error: errorLabel(error),
      });
      return;
    }
    for (const userId of audience) {
      try {
        await deps.publish(userId, {
          type: 'meetup.updated',
          data: { meetup_id: meetupId, status },
        });
      } catch (error) {
        deps.logger.warn('meetup.updated not published', {
          meetup_id: meetupId,
          error: errorLabel(error),
        });
      }
    }
  },
  trustedContactUpdated: async (memberId, contactId, status) => {
    try {
      await deps.publish(memberId, {
        type: 'trusted_contact.updated',
        data: { id: contactId, status },
      });
    } catch (error) {
      deps.logger.warn('trusted_contact.updated not published', {
        contact_id: contactId,
        error: errorLabel(error),
      });
    }
  },
});
