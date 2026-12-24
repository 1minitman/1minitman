-- 0278 · MOD-18-DB-04 (P-0979; TRX-754, TRX-090; GAP-MOD18-12, decided 26 Nov 2026): the data path
-- of the launch measure "OTP delivery success (Nigeria)" [UF §13.2]: delivered ÷ sent OTP messages
-- to Nigerian numbers. otp_challenges stored neither a country nor a delivery outcome.
--
--   country             the destination's country, from the number's dial code when the challenge
--                       is created (countries.dial_code, the longest prefix; null for an e-mail
--                       code, or a dial code several countries share); the number itself is never
--                       stored, only its hash, as before
--   delivered_at        when the provider reported the message delivered
--   delivery_failed_at  when the provider reported it failed
--
-- The two delivery columns are written by the provider's delivery receipts. No OTP SMS is sent yet
-- (the member-identity phone sender is unwired, GAP-MOD03-36), so nothing writes them today: the
-- task that wires the phone sender stores provider_msg_id and applies the Termii and Twilio
-- receipts to these columns (coordinator, 24 Dec 2026; GAP-MOD18-12 narrowed to that).
--
-- Run notes
--   * Names no role; the columns follow the table's existing grants.
--   * Not safe to run twice (ADD COLUMN); the runner applies it once.

ALTER TABLE otp_challenges
  ADD COLUMN country iso_country,
  ADD COLUMN delivered_at timestamptz,
  ADD COLUMN delivery_failed_at timestamptz;

COMMENT ON COLUMN otp_challenges.country IS 'The destination''s country from its dial code at creation (longest prefix; null for e-mail or a shared dial code). Migration 0278 (TRX-754).';
COMMENT ON COLUMN otp_challenges.delivered_at IS 'When the provider reported the code delivered (its receipt). Migration 0278 (TRX-754).';
COMMENT ON COLUMN otp_challenges.delivery_failed_at IS 'When the provider reported the code failed (its receipt). Migration 0278 (TRX-754).';
