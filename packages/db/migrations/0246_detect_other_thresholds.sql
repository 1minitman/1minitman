-- 0246 · MOD-17-WRK-02b, the six other detection rules' thresholds (P-0847; TRX-621), as ruled by
-- api-coordinator on 22 Dec 2026. Phase: expand; data only (descriptions).
--
-- As 0244 did for the two sign-in rules: each key's description names its exact shape, which the
-- admin write checks and the worker reads (`@1minitman/contracts` `security-detect.ts`), and what
-- the rule counts. Sign-up farming, scraping and webhook forgery count what one network did on
-- their routes (`api_request_ip_rollups`): the sources the plan names store no network (sign-ups,
-- webhook events) or no member scheme (scraping by member, GAP-MOD17-16). The values stay null:
-- the owner sets them (GAP-MOD17-07).
--
-- Run notes
--   * Only the descriptions change; safe to run again.

UPDATE remote_config
   SET description = 'OTP abuse: {"window_minutes": 1 to 1440, "threshold": at least 1}. Fires when codes sent for requests from one network (/24 or /48) within the window reach threshold. null: rule off (AD-41)'
 WHERE key = 'security.detect.otp_abuse';

UPDATE remote_config
   SET description = 'Sign-up farming: {"window_minutes": 1 to 1440, "threshold": at least 1}. Fires when sign-up codes sent (POST /v1/auth/email/start answered 2xx) to one network (/24 or /48) within the window reach threshold. null: rule off (AD-41)'
 WHERE key = 'security.detect.signup_farming';

UPDATE remote_config
   SET description = 'Scraping: {"window_minutes": 1 to 1440, "threshold": at least 1}. Fires when discovery reads (the deck and spec profiles) from one network (/24 or /48) within the window reach threshold; per network, not yet per member (GAP-MOD17-16). null: rule off (AD-41)'
 WHERE key = 'security.detect.scraping';

UPDATE remote_config
   SET description = 'Webhook forgery: {"window_minutes": 1 to 1440, "threshold": at least 1}. Fires when webhook calls refused with a 4xx (an invalid signature, an unreadable body or an unknown vendor) from one network (/24 or /48) within the window reach threshold. null: rule off (AD-41)'
 WHERE key = 'security.detect.webhook_forgery';

UPDATE remote_config
   SET description = 'Error spike: {"window_minutes": 1 to 1440, "threshold": at least 1}. Fires when server errors (5xx) answered to one network (/24 or /48), on any route, within the window reach threshold. null: rule off (AD-41)'
 WHERE key = 'security.detect.error_spike';

UPDATE remote_config
   SET description = 'Admin attack: {"window_minutes": 1 to 1440, "threshold": at least 1}. Fires when failed console sign-in steps from one network (/24 or /48) within the window reach threshold. null: rule off (AD-41)'
 WHERE key = 'security.detect.admin_attack';
