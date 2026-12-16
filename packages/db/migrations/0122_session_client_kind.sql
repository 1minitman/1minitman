-- 0122 · MOD-03-API-followup-session-client-kind (P-0517; TRX-303; GAP-MOD03-109, GAP-MOD10-50).
--
-- `sessions.client_kind`: whether a member's session was started by the web app ('web', the
-- `X-Client-Mode: web` request that signed in, signed up, or reset a password) or by the app
-- ('app'). It is set when the session is created and never changes: a refresh keeps the session
-- row and so its kind, and a later request's header changes nothing. Billing reads it from the
-- access token (claim `ck`) to tell a web session from an app one (web checkout, MOD-10-API-04).
--
-- Run notes
--   * Every existing session becomes 'app', the safe side: web checkout then needs a fresh web
--     sign-in after the deploy. The default is dropped once they are filled, so every new session
--     must name its kind.
--   * A change of the kind is refused by trigger (42501) for every login.
--   * Down: drop the trigger, its function and the column.

ALTER TABLE sessions ADD COLUMN IF NOT EXISTS client_kind text NOT NULL DEFAULT 'app'
  CONSTRAINT ck_sessions_client_kind CHECK (client_kind IN ('web', 'app'));
ALTER TABLE sessions ALTER COLUMN client_kind DROP DEFAULT;
COMMENT ON COLUMN sessions.client_kind IS
  'web or app: the client that started the session (X-Client-Mode at sign-in, sign-up or reset); never changes. Access-token claim ck. P-0517, TRX-303.';

CREATE OR REPLACE FUNCTION sessions_client_kind_fixed() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.client_kind IS DISTINCT FROM OLD.client_kind THEN
    RAISE EXCEPTION 'a session''s client kind never changes' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION sessions_client_kind_fixed() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_sessions_client_kind_fixed ON sessions;
CREATE TRIGGER trg_sessions_client_kind_fixed BEFORE UPDATE OF client_kind ON sessions
  FOR EACH ROW EXECUTE FUNCTION sessions_client_kind_fixed();
