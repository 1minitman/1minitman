-- MOD-03-DB-01 (TRX-067, TRX-131). Member identity: the onboarding account, its jobs and config.
--
-- 1. users.first_name may be NULL while sign-up is at step 3 or before (GAP-MOD03-01, TRX-067).
--    The users row exists from the e-mail code (E2); C3 asks for the name. A Google or Apple
--    sign-up enters at step 3 with first_name NULL when the provider shares no name (TRX-131).
-- 2. users.onboarding_draft holds steps 5-7 (and a provider nickname) until C4 creates the
--    profile, then is cleared (GAP-MOD03-02, TRX-067).
-- 3. Two jobs (TRX-058, GAP-MOD03-05), on minutes no other job uses:
--    auth.device_challenges.expire hourly at :25: a pending new-device challenge whose code
--    expired unconfirmed is marked expired (TRX-131);
--    auth.onboarding.purge daily at 03:45 deletes an account still in onboarding
--    auth.onboarding_purge_days (30, owner 9 Dec 2026, TRX-101) after it was created ([TR §16.1]).
--    Each scan has a partial index.
-- 4. The three remote_config keys that copy a rate-limit policy are removed: the policies are the
--    enforcement source (GAP-MOD03-06, TRX-037, TRX-131). The client learns a lockout's length
--    from the 423 `until`, never from config.
-- 5. auth.session_absolute_days, the absolute member session lifetime, is 90 days (owner,
--    9 Dec 2026; GAP-MOD03-08 (a), TRX-101). The group and unit of the module's other keys follow
--    their prefix (TRX-052).

-- 1. The name may wait until C3.
ALTER TABLE users ALTER COLUMN first_name DROP NOT NULL;
ALTER TABLE users ADD CONSTRAINT ck_users_name_onboarding
  CHECK (first_name IS NOT NULL OR (status = 'onboarding' AND onboarding_step <= 3));
COMMENT ON CONSTRAINT ck_users_name_onboarding ON users IS
  'TRX-067: first_name is NULL only while the account is in onboarding at step 3 or before.';

-- 2. The onboarding draft.
ALTER TABLE users ADD COLUMN onboarding_draft jsonb
  CHECK (onboarding_draft IS NULL OR jsonb_typeof(onboarding_draft) = 'object');
COMMENT ON COLUMN users.onboarding_draft IS
  'TRX-067: answers of onboarding steps 5-7 (birth date, gender, interest, intention) and a provider nickname, held until C4 creates the profile and cleared there. PII: personal (holds the birth date). Deleted with the row on an under-18 answer (TRX-060).';

-- 3. Jobs and their scans.
INSERT INTO worker_jobs (name, schedule, cron, description, module, run_now_allowed, is_destructive, is_active, source_ref) VALUES
  ('auth.device_challenges.expire', 'hourly', '25 * * * *',
   'Mark a pending new-device challenge expired when its code expired unconfirmed', 'A31', true, false, true,
   'TRX-058, TRX-131'),
  ('auth.onboarding.purge', 'daily', '45 3 * * *',
   'Delete accounts left in onboarding auth.onboarding_purge_days after creation', 'A36', false, true, true,
   'TRX-058, TRX-101, TR §16.1')
ON CONFLICT (name) DO NOTHING;

CREATE INDEX idx_ndc_pending ON new_device_challenges (otp_challenge_id)
  WHERE answer = 'pending' AND confirmed_at IS NULL;
CREATE INDEX idx_users_onboarding_created ON users (created_at)
  WHERE status = 'onboarding';

-- 4. Policies, not config, hold the login and code-send limits.
DELETE FROM remote_config
 WHERE key IN ('login.max_wrong_passwords', 'login.lockout_minutes', 'otp.max_sends_per_hour');

-- 5. The owner's values (9 Dec 2026, TRX-101); the module's keys get their group and unit.
INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, unit, group_key) VALUES
  ('auth.session_absolute_days', '90', 'int',
   'Absolute member session lifetime', false,
   'TR §8.1, GAP-MOD03-08, TRX-101 (owner 9 Dec 2026)', 'days', 'auth'),
  ('auth.onboarding_purge_days', '30', 'int',
   'Age at which an account still in onboarding is deleted by auth.onboarding.purge', false,
   'TR §16.1, GAP-MOD03-05, TRX-101 (owner 9 Dec 2026)', 'days', 'auth')
ON CONFLICT (key) DO NOTHING;
-- The purge deletes people: its age is bounded so no edit can purge a sign-up in progress. The
-- bounds are a safety guard asked for in review of #154, not a sourced rule; the owner may change
-- them (GAP-MOD03-14). A null value means the job purges nothing (MOD-03-WRK-01).
UPDATE remote_config SET min_value = 7, max_value = 365 WHERE key = 'auth.onboarding_purge_days';

UPDATE remote_config SET group_key = 'auth' WHERE key IN ('auth.age_gate_block_days', 'auth.password_min_length') AND group_key IS NULL;
UPDATE remote_config SET unit = 'characters' WHERE key = 'auth.password_min_length' AND unit IS NULL;
UPDATE remote_config SET group_key = 'otp' WHERE key IN ('otp.ttl_minutes', 'otp.resend_seconds') AND group_key IS NULL;
UPDATE remote_config SET unit = 'minutes' WHERE key = 'otp.ttl_minutes' AND unit IS NULL;
UPDATE remote_config SET unit = 'seconds' WHERE key = 'otp.resend_seconds' AND unit IS NULL;
UPDATE remote_config SET group_key = 'nickname', unit = 'days'
 WHERE key IN ('nickname.change_cooldown_days', 'nickname.hold_days') AND group_key IS NULL AND unit IS NULL;
