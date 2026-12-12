// Pending-action replay after approval (MOD-06-API-08, P-0417, TRX-229; plan §4.3 rule 22). Pure.
//
// A member stopped at the Black Badge gate left one `pending_actions` row. On approval it runs once:
// a server kind through its module's normal path (a Like or Somewhat through MOD-07's reactions),
// a client kind handed to the app once in `GET /v1/badge/status`, which then navigates.

/** Kinds the server replays through a registered `PendingActionReplayer`. */
export const SERVER_REPLAY_KINDS: ReadonlySet<string> = new Set(['like', 'somewhat']);

/** Kinds the app performs itself: delivered once, then completed. */
export const isClientKind = (kind: string): boolean => !SERVER_REPLAY_KINDS.has(kind);
