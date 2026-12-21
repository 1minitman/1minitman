-- 0223 · MOD-14 rule 17 / MOD-16 rule 29, a contact-form data request opens a privacy request
-- (P-0764; TRX-539; GAP-MOD14-34; coordinator, 21 Dec 2026). Phase: expand.
--
-- `contact.route_submissions` now opens a `privacy_requests` row (source `web_form`) for a
-- `data_request` submission whose topic names a request kind. One request per submission: the
-- worker routes a row once under its lock, and this partial unique index is the backstop its
-- `ON CONFLICT … DO NOTHING` relies on if a retry races. Rows without a submission (app, e-mail,
-- staff) are not covered.
--
-- Run notes
--   * No data changes. Before this, nothing wrote `contact_submission_id`, so no duplicates exist.
--   * The index is built in this file's transaction; the table is small (one row per request).
--   * Safe to run a second time.

CREATE UNIQUE INDEX IF NOT EXISTS uq_privacy_request_submission
  ON privacy_requests (contact_submission_id) WHERE contact_submission_id IS NOT NULL;
COMMENT ON INDEX uq_privacy_request_submission IS
  'One privacy request per contact submission (0223, P-0764, GAP-MOD14-34).';
