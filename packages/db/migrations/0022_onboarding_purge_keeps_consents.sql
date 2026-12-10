-- 0022 · MOD-03-WRK-01 (GAP-MOD03-21, owner 9 Dec 2026, option (b); TRX-141). The onboarding
-- purge deletes an abandoned sign-up, but its consent records are accountability evidence (NDPA):
-- they stay for 6 years under a pseudonym instead of the person's id.
--
-- 1. consent_records.subject_pseudonym: a random id that stands in for the person once their
--    account is purged. user_id becomes nullable and its foreign key ON DELETE SET NULL; a CHECK
--    keeps exactly one of the two filled in, so a row can never lose its subject. (Any other
--    deletion of a user who has consents fails on that CHECK until its own path is built.)
-- 2. The ledger stays append-only. Its trigger now refuses every UPDATE and DELETE except one
--    change: user_id set to NULL and a pseudonym set where there was none, every other column
--    unchanged, made by the table's owner. Application roles are never the owner; only the
--    function below (SECURITY DEFINER, owned by the migration role) acts as the owner.
-- 3. purge_onboarding_user(uuid): refuses unless the account is still in onboarding, gives all of
--    that user's consent rows one fresh pseudonym, then deletes the user (the rest of the
--    member's rows cascade or are set NULL). The worker gets EXECUTE on this function only
--    (roles.sql), never the right to change the ledger or session_replication_role.

-- 1. The pseudonym.
ALTER TABLE consent_records ADD COLUMN subject_pseudonym uuid;
ALTER TABLE consent_records ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE consent_records DROP CONSTRAINT consent_records_user_id_fkey;
ALTER TABLE consent_records ADD CONSTRAINT consent_records_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE consent_records ADD CONSTRAINT ck_consent_subject
  CHECK ((user_id IS NULL) <> (subject_pseudonym IS NULL));
COMMENT ON COLUMN consent_records.subject_pseudonym IS
  'GAP-MOD03-21 (TRX-141): set, with user_id cleared, when auth.onboarding.purge deletes an account still in onboarding. One random id per purged person; it links to nothing. PII: pseudonymised.';
COMMENT ON TABLE consent_records IS 'Append-only consent log (LG6 "consent history"): C5 Terms/Privacy/Guidelines (version + time), B3 biometric consent (separate, explicit), P3 genotype and faith, marketing, research, location, push, analytics, trusted-contact third-party consent. Withdrawal is a new row. Kept for the life of the account + 6 years as accountability evidence (NDPA); for an account purged in onboarding (auth.onboarding.purge), 6 years after the purge under subject_pseudonym (GAP-MOD03-21, TRX-141), removed after that by MOD-16 retention. PII: personal; pseudonymised after an onboarding purge.';

-- 2. Append-only, but for the owner's pseudonymisation.
CREATE FUNCTION forbid_consent_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND current_user = (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = TG_RELID)
     AND OLD.user_id IS NOT NULL AND NEW.user_id IS NULL
     AND OLD.subject_pseudonym IS NULL AND NEW.subject_pseudonym IS NOT NULL
     AND (to_jsonb(NEW) - 'user_id' - 'subject_pseudonym')
       = (to_jsonb(OLD) - 'user_id' - 'subject_pseudonym') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION '% is append-only (% refused)', TG_TABLE_NAME, TG_OP USING ERRCODE = '42501';
END $$;
COMMENT ON FUNCTION forbid_consent_mutation() IS
  'BEFORE UPDATE OR DELETE on consent_records: append-only, except the pseudonymisation of GAP-MOD03-21 (user_id to NULL, subject_pseudonym set, nothing else) by the table owner, which only purge_onboarding_user() acts as.';
DROP TRIGGER trg_consents_immutable ON consent_records;
CREATE TRIGGER trg_consents_immutable BEFORE UPDATE OR DELETE ON consent_records
  FOR EACH ROW EXECUTE FUNCTION forbid_consent_mutation();

-- 3. The purge.
CREATE FUNCTION purge_onboarding_user(p_user uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_status text;
  v_pseudonym uuid := gen_random_uuid();  -- one per person, for all of their rows
  v_kept integer;
BEGIN
  SELECT status::text INTO v_status FROM users WHERE id = p_user FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'user % does not exist', p_user USING ERRCODE = 'P0002';
  END IF;
  IF v_status <> 'onboarding' THEN
    RAISE EXCEPTION 'user % is not in onboarding', p_user USING ERRCODE = '55000';
  END IF;
  UPDATE consent_records SET subject_pseudonym = v_pseudonym, user_id = NULL
   WHERE user_id = p_user;
  GET DIAGNOSTICS v_kept = ROW_COUNT;
  DELETE FROM users WHERE id = p_user;
  RETURN v_kept;
END $$;
REVOKE EXECUTE ON FUNCTION purge_onboarding_user(uuid) FROM PUBLIC;
COMMENT ON FUNCTION purge_onboarding_user(uuid) IS
  'GAP-MOD03-21 (TRX-141): deletes an account still in onboarding; its consent records stay under one fresh pseudonym. Returns the number of consent records kept. SECURITY DEFINER: the worker may run it (roles.sql) but cannot change the ledger itself.';
