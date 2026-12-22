-- 0244 · MOD-17-WRK-02a, the two login detection rules' thresholds (P-0846; TRX-620), as ruled by
-- api-coordinator on 22 Dec 2026. Phase: expand; data only (descriptions).
--
-- The eight `security.detect.*` keys were seeded null (rule off, AD-41) with the description
-- "(window, threshold)". The two rules `security.detect` evaluates from P-0846 on get their exact
-- JSON shape, which the admin write checks and the worker reads (`@1minitman/contracts`
-- `security-detect.ts`). The values stay null: the owner sets them (GAP-MOD17-07).
--
-- Run notes
--   * Only the description changes; safe to run again.

UPDATE remote_config
   SET description = 'Credential stuffing: {"window_minutes": 1 to 1440, "threshold": at least 1}. Fires when failed password sign-ins (wrong credentials) from one network (/24 or /48) within the window reach threshold. null: rule off (AD-41)'
 WHERE key = 'security.detect.credential_stuffing';

UPDATE remote_config
   SET description = 'Password spraying: {"window_minutes": 1 to 1440, "threshold": at least 1, "accounts": at least 2}. Fires when at least accounts distinct accounts failed password sign-in (wrong credentials) from one network (/24 or /48) within the window, each at most threshold times. null: rule off (AD-41)'
 WHERE key = 'security.detect.password_spraying';
