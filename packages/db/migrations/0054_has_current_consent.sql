-- MOD-04-API-02 (P-0385; TRX-208, TRX-202).
--
-- has_current_consent(user, kind): true when the member's latest consent record of that kind is a
-- grant. The discovery count calls it for deal-breakers on sensitive option sets (faith, genotype):
-- after a withdrawal the answer may remain up to 30 days (LG6), and must not decide counts.
-- consent_records is under row-level security (consents_own), so a member's own transaction cannot
-- read another member's consents; like is_blocked_pair() the function runs as its owner, answers one
-- boolean and nothing else, pins pg_temp last in its search_path, and is not executable by PUBLIC.
-- roles.sql grants it to app_api only: the count SQL is its one caller (TRX-208).
--
-- Run notes
--   * Additive; safe on a live database. CREATE OR REPLACE keeps a re-run harmless.

CREATE OR REPLACE FUNCTION has_current_consent(p_user uuid, p_kind consent_kind_t) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT COALESCE((
    SELECT cr.action = 'granted' FROM consent_records cr
     WHERE cr.user_id = p_user AND cr.kind = p_kind
     ORDER BY cr.created_at DESC, cr.id DESC
     LIMIT 1), false);
$$;

COMMENT ON FUNCTION has_current_consent(uuid, consent_kind_t) IS
  'True when the latest consent record of the kind is a grant. Called only by the discovery count for sensitive deal-breakers (TRX-208).';

REVOKE EXECUTE ON FUNCTION has_current_consent(uuid, consent_kind_t) FROM PUBLIC;
