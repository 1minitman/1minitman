-- 0080 · MOD-00-SEC-followup-medium-lows (P-0462; TRX-253; coordinator 12 Dec 2026): tighter member
-- and admin access on eleven objects, from the database access review (agent-ops/rls-audit-P-0443.md,
-- items M1, M2, M5, M6, L2 to L7; L1 follows in P-0464 once its function is on develop).
-- Phase: expand. No column or table is dropped; policies are replaced by narrower ones, and the
-- column grants that pair with them are in roles/roles.sql (they must be re-applied after its
-- blanket grant on every run).
--
-- M1 · data_export_requests: a member reads its own requests and files a new one in its initial
--      state; the worker fills and updates the row. (Column grant: roles.sql.)
-- M2 · v_current_consents runs with the caller's rights, so consent_records' own-row policy applies
--      through it. The analytics consent check already runs in the member's transaction.
-- M5 · trusted_contacts: a member adds a contact only in its waiting state (the contact confirms
--      by SMS), edits the descriptive fields, and removes by setting removed_at. (roles.sql.)
-- M6 · The admin API reads every column of the member credential, token and payment tables except
--      the secret ones: password_hash, token_hash, code_hash, push_tokens.token and
--      provider_token_ref. Column grants only: roles.sql. The Member 360 devices tab shows a push
--      token's last four characters: they are the generated column push_tokens.token_last4, so the
--      admin API reads them without the token (coordinator, 12 Dec 2026).
-- L2 · Partitions carry exactly the table privileges of their parent, never more, and none for the
--      two API roles where the parent has row security (the rows are reached through the parent):
--      match_partition_privileges() applies that to one partition; roles.sql applies it to every
--      partition after its blanket grant, and ensure_monthly_partitions() to each new one.
-- L3 · The member API takes no numbers from the audit chain sequence (roles.sql).
-- L4 · No app role writes PostGIS's spatial_ref_sys (roles.sql).
-- L5 · v_member_entitlements runs with the caller's rights (it reads users, role_entitlements and
--      account_restrictions, none of which has row policies today).
-- L6 · blocks: a member reads and adds its own blocks and ends one by setting unblocked_at; rows
--      are kept. inbox_items: a member reads its own items and marks them read; items are written
--      by the worker. (roles.sql.)
-- L7 · consent_records: a consent cites a published legal document, or none; outside production
--      a draft is accepted too, as account set-up offers the drafts there.
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: the column grants of M1, M5, M6 and L6 and the
--     partition loop of L2 are there.
--   * Safe to run a second time.

-- M1 -------------------------------------------------------------------------------------------
DROP POLICY IF EXISTS exports_own ON data_export_requests;
DROP POLICY IF EXISTS exports_member_read ON data_export_requests;
DROP POLICY IF EXISTS exports_member_request ON data_export_requests;
CREATE POLICY exports_member_read ON data_export_requests FOR SELECT
  USING (user_id = app_current_user_id());
CREATE POLICY exports_member_request ON data_export_requests FOR INSERT
  WITH CHECK (user_id = app_current_user_id() AND status = 'requested' AND storage_key IS NULL);

-- M2 -------------------------------------------------------------------------------------------
ALTER VIEW v_current_consents SET (security_invoker = true);

-- M5 -------------------------------------------------------------------------------------------
DROP POLICY IF EXISTS trusted_own ON trusted_contacts;
DROP POLICY IF EXISTS trusted_member_read ON trusted_contacts;
DROP POLICY IF EXISTS trusted_member_add ON trusted_contacts;
DROP POLICY IF EXISTS trusted_member_edit ON trusted_contacts;
CREATE POLICY trusted_member_read ON trusted_contacts FOR SELECT
  USING (user_id = app_current_user_id());
CREATE POLICY trusted_member_add ON trusted_contacts FOR INSERT
  WITH CHECK (user_id = app_current_user_id() AND status = 'waiting_opt_in'
              AND opted_in_at IS NULL AND opted_out_at IS NULL AND removed_at IS NULL);
CREATE POLICY trusted_member_edit ON trusted_contacts FOR UPDATE
  USING (user_id = app_current_user_id()) WITH CHECK (user_id = app_current_user_id());

-- M6 -------------------------------------------------------------------------------------------
-- The masking the Member 360 store applied in its query, kept by the table instead.
ALTER TABLE push_tokens ADD COLUMN IF NOT EXISTS token_last4 text
  GENERATED ALWAYS AS (CASE WHEN char_length(token) > 4 THEN right(token, 4) ELSE '' END) STORED;
COMMENT ON COLUMN push_tokens.token_last4 IS 'The token''s last four characters, empty for a token of four or fewer; what the admin API reads instead of token (migration 0080, M6).';

-- L2 -------------------------------------------------------------------------------------------
-- Gives one partition the table privileges its parent holds for each app role, and nothing else.
-- Column grants are not copied. Row policies apply to a partitioned table through its parent, not to
-- a partition queried by name: so where the parent has row security, the two API roles get nothing on
-- the partition (they reach the rows through the parent), and only the worker, which bypasses row
-- security, keeps its parent's privileges.
CREATE OR REPLACE FUNCTION match_partition_privileges(p_partition regclass)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_parent regclass; v_role text; v_priv text; v_rls boolean;
BEGIN
  SELECT i.inhparent::regclass INTO v_parent FROM pg_inherits i WHERE i.inhrelid = p_partition;
  IF v_parent IS NULL THEN
    RAISE EXCEPTION 'match_partition_privileges: % is not a partition', p_partition USING ERRCODE = '22023';
  END IF;
  SELECT c.relrowsecurity INTO v_rls FROM pg_class c WHERE c.oid = v_parent;
  FOREACH v_role IN ARRAY ARRAY['app_api', 'app_admin_api', 'app_worker'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role);
    EXECUTE format('REVOKE ALL ON %s FROM %I', p_partition, v_role);
    CONTINUE WHEN v_rls AND v_role IN ('app_api', 'app_admin_api');
    FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(v_role, v_parent, v_priv) THEN
        EXECUTE format('GRANT %s ON %s TO %I', v_priv, p_partition, v_role);
      END IF;
    END LOOP;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION match_partition_privileges(regclass) FROM PUBLIC;
COMMENT ON FUNCTION match_partition_privileges(regclass) IS 'Gives a partition the app roles'' table privileges of its parent, never more (migration 0080, TRX-253). Called by roles.sql for every partition and by ensure_monthly_partitions() for each new one.';

-- The 0036 definition (TRX-179), with each new partition given its parent's privileges.
CREATE OR REPLACE FUNCTION ensure_monthly_partitions(p_parent text, p_from date, p_months int)
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_start date := date_trunc('month', p_from)::date;
  v_lo date; v_hi date; v_name text; v_made int := 0;
  v_tries constant int := 5;
  v_wait_ms constant int := least(500, extract(epoch FROM current_setting('deadlock_timeout')::interval) * 500);
  v_deadline timestamptz;
  v_caller text := current_setting('lock_timeout');
BEGIN
  FOR i IN 0 .. p_months - 1 LOOP
    v_lo := (v_start + make_interval(months => i))::date;
    v_hi := (v_start + make_interval(months => i + 1))::date;
    v_name := p_parent || '_p' || to_char(v_lo, 'YYYYMM');
    CONTINUE WHEN to_regclass(v_name) IS NOT NULL;
    FOR v_try IN 1 .. v_tries LOOP
      BEGIN
        v_deadline := clock_timestamp() + make_interval(secs => v_wait_ms / 1000.0);
        PERFORM lock_partitioned_table_for_ddl(p_parent::regclass, false, v_deadline);
        IF to_regclass(v_name) IS NULL THEN  -- another run may have made it meanwhile
          PERFORM lock_timeout_until(v_deadline);  -- the DDL's own locks share the deadline
          EXECUTE format('CREATE TABLE %I PARTITION OF %I FOR VALUES FROM (%L) TO (%L)',
                         v_name, p_parent, v_lo::timestamptz, v_hi::timestamptz);
          -- 0080 (TRX-253): the new partition opens to no role beyond its parent's privileges.
          PERFORM match_partition_privileges(v_name::regclass);
          v_made := v_made + 1;
        END IF;
        PERFORM set_config('lock_timeout', v_caller, true);
        EXIT;
      EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
        IF v_try = v_tries THEN
          RAISE EXCEPTION 'ensure_monthly_partitions: % stayed locked through % tries of %ms', v_name, v_tries, v_wait_ms
            USING ERRCODE = '55P03', HINT = 'Writers held the tables; the job retries later.';
        END IF;
        PERFORM pg_sleep(0.05 * v_try + random() * 0.1);
      END;
    END LOOP;
  END LOOP;
  RETURN v_made;
END $$;
COMMENT ON FUNCTION ensure_monthly_partitions(text, date, int) IS 'Creates missing monthly partitions <parent>_pYYYYMM, each with its parent''s privileges (migration 0080, TRX-253). Job: partitions.ensure (monthly). Takes its locks through lock_partitioned_table_for_ddl, all of one try by one deadline of half the deadlock_timeout (500 ms at most), up to 5 tries, then raises 55P03 (migration 0036, TRX-179). Old partitions are detached and archived by retention jobs.';

-- L5 -------------------------------------------------------------------------------------------
ALTER VIEW v_member_entitlements SET (security_invoker = true);

-- L6 -------------------------------------------------------------------------------------------
DROP POLICY IF EXISTS blocks_own ON blocks;
DROP POLICY IF EXISTS blocks_member_read ON blocks;
DROP POLICY IF EXISTS blocks_member_add ON blocks;
DROP POLICY IF EXISTS blocks_member_end ON blocks;
CREATE POLICY blocks_member_read ON blocks FOR SELECT USING (blocker_id = app_current_user_id());
CREATE POLICY blocks_member_add ON blocks FOR INSERT WITH CHECK (blocker_id = app_current_user_id());
CREATE POLICY blocks_member_end ON blocks FOR UPDATE
  USING (blocker_id = app_current_user_id()) WITH CHECK (blocker_id = app_current_user_id());

DROP POLICY IF EXISTS inbox_own ON inbox_items;
DROP POLICY IF EXISTS inbox_member_read ON inbox_items;
DROP POLICY IF EXISTS inbox_member_mark ON inbox_items;
CREATE POLICY inbox_member_read ON inbox_items FOR SELECT USING (user_id = app_current_user_id());
CREATE POLICY inbox_member_mark ON inbox_items FOR UPDATE
  USING (user_id = app_current_user_id()) WITH CHECK (user_id = app_current_user_id());

-- L7 -------------------------------------------------------------------------------------------
DROP POLICY IF EXISTS consents_add ON consent_records;
CREATE POLICY consents_add ON consent_records FOR INSERT
  WITH CHECK (user_id = app_current_user_id()
              AND (document_id IS NULL
                   OR EXISTS (SELECT 1 FROM legal_documents d
                               WHERE d.id = consent_records.document_id
                                 AND (d.status = 'published'
                                      OR (d.status = 'draft' AND app_env() IS DISTINCT FROM 'production')))));
