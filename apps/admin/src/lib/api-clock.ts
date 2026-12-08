/**
 * The API's clock, as this tab last heard it. A session's times (`idle_expires_at`,
 * `expires_at`) are the API's, so they are compared with the API's "now", not the computer's:
 * a computer clock that runs fast or slow must not warn or lock early or late (admin spec A03).
 * Every `/admin/v1` answer carries a `Date` header, to the second; the difference to this
 * computer's clock is kept and applied.
 */
let ahead = 0;

/** Called with each API answer's `Date` header. */
export const heardApiDate = (header: string | null, receivedAt = Date.now()) => {
  if (!header) return;
  const at = Date.parse(header);
  if (Number.isFinite(at)) ahead = at - receivedAt;
};

/** The time on the API's clock. Until an answer has been heard: this computer's clock. */
export const apiNow = (localNow = Date.now()) => localNow + ahead;

/** For tests. */
export const forgetApiClock = () => {
  ahead = 0;
};
