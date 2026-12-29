import { MemberStatusSavedSchema, PRESENCES, STATUS_NOTE_MAX } from '@1minitman/contracts';
import type { z } from 'zod';
import { api, parseResponse } from './api';
import type { SignedClient } from './auth/security';
import { useNetworkStore } from './network';
import { recordDropped } from './dropped-writes';
import { clientError } from './errors';
import { outbox as appOutbox, type Outbox } from './outbox';

/**
 * D2 status (MOD-07-MOB-04, P-0716, TRX-496): presence and the optional status note, read from
 * `GET /v1/me` (`presence_pref`, `status_note`; P-0729, GAP-MOD07-41) and saved with
 * `PUT /v1/me/status`. Online, a save is sent at once so a refusal (the note's contact-detail
 * filter, an Invisible without Gold) shows on the sheet; offline it is queued and sent on
 * reconnect, in order, so the last choice wins.
 */

export type Presence = (typeof PRESENCES)[number];
export type StatusSaved = z.infer<typeof MemberStatusSavedSchema>;
export { PRESENCES, STATUS_NOTE_MAX };

export const STATUS_KIND = 'status';

/** The entitlement that unlocks Invisible (`presence.invisible`, Gold). */
export const INVISIBLE_ENTITLEMENT = 'presence.invisible';

export interface StatusCalls {
  save: (presence: Presence, note: string | null) => Promise<StatusSaved>;
}

export const createStatusCalls = (client: SignedClient): StatusCalls => ({
  save: async (presence, note) =>
    parseResponse(
      MemberStatusSavedSchema,
      (await client.PUT('/v1/me/status', { body: { presence, note } })).data,
    ),
});

export const statusCalls = createStatusCalls(api as unknown as SignedClient);

/** Code points, as the API counts the note (`boundedText`). */
export const noteLength = (note: string) => Array.from(note).length;

/** The note as sent: trimmed, or null when empty. */
export const noteOf = (draft: string): string | null => (draft.trim() ? draft.trim() : null);

export type SaveOutcome = { sent: StatusSaved } | { queued: true };

/**
 * Sends now when online (refusals reach the caller); offline, queues it. P-1184 (TRX-958): when the
 * outbox does not keep it (full, the device could not save it, or nobody known to be signed in),
 * it is not "queued": the no-connection error reaches the caller, as an unsent save would.
 */
export const saveStatus = async (
  presence: Presence,
  note: string | null,
  calls: StatusCalls = statusCalls,
  box: Outbox = appOutbox,
): Promise<SaveOutcome> => {
  if (useNetworkStore.getState().online === false) {
    if (box.enqueue(STATUS_KIND, { presence, note }) === null) throw clientError('no_connection');
    return { queued: true };
  }
  return { sent: await calls.save(presence, note) };
};

/** The outbox sender for a status saved offline, registered by the app's providers. */
export const registerStatusSender = (box: Outbox = appOutbox, calls: StatusCalls = statusCalls) =>
  box.registerSender(STATUS_KIND, {
    // P-1013 (TRX-789) X5: a refused status (the note filter, Invisible without Gold) is told,
    // and the chip shows the saved one again (`DroppedNotice`).
    onDropped: recordDropped('status'),
    send: async (item) => {
      await calls.save(
        item.payload.presence as Presence,
        (item.payload.note as string | null | undefined) ?? null,
      );
    },
  });
