-- 0322 · P-1043 (TRX-819; P-1040 survey of admin access to member data): a console export's link
-- gets a short life of its own, the newsletter export needs a fresh step-up, and the case and
-- report permissions are no longer held in a city scope. Phase: expand; data only.
--
-- Coordinator rulings (26 Dec 2026):
--
--   1. admin.export_link_ttl_minutes 60 (5..60): `POST /admin/v1/exports/{id}/download-link` signs
--      its URL for min(this key, the file's time left). The file's own life (`expires_at`, from
--      admin.export_link_valid_hours) is unchanged. The API reads the key on every request and holds
--      the value to these bounds itself.
--   2. newsletter.export requires_reauth = true (seeded false in the baseline).
--   3. City scope off the case and report permissions (cases.read, cases.claim, reports.read,
--      reports.action; cases.assign never had it). The A14 and report queues have never matched a
--      city scope (the code answers false for it), so no admin loses a row they could see. A live
--      city grant of a role whose every permission loses city here stops this file with an error
--      (ruling (ii)); a role with another permission that still allows city keeps its grant. Each
--      live city grant of a role holding a case or report key is named in a NOTICE. Nothing is
--      removed: revoke or re-scope a blocking grant (A05) and run again.
--
-- Run notes
--   * Data only; safe on a live database and to run a second time (a value an editor set is kept).
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0257.
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts.
--   * Down: delete the key; set newsletter.export requires_reauth = false; add 'city' back to the
--     four permissions' allowed_scopes.

-- 1 ------------------------------------------------------------------------------------------
INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('admin.export_link_ttl_minutes', '60', 'int',
   'Minutes one console export download link lives (never past the file''s own expiry)',
   false, 'TRX-819', 5, 60, 'minutes', 'admin')
ON CONFLICT (key) DO NOTHING;

-- 2 ------------------------------------------------------------------------------------------
UPDATE admin_permissions SET requires_reauth = true WHERE key = 'newsletter.export';

-- 3 ------------------------------------------------------------------------------------------
-- P-1043 (TRX-819), coordinator ruling (ii): only a live city grant of a role whose every
-- permission loses city here (each is a case or report key, or allows no city scope) stops the
-- file. A role with another permission that still allows city (users.read + cases.read) keeps its
-- grant; the case and report code already sees nothing through a city scope. Each live city grant
-- of a role holding a case or report key is named in a NOTICE for the deploy log. Nothing is
-- deleted.
DO $$
DECLARE
  r record;
  v_blocking integer := 0;
BEGIN
  FOR r IN
    SELECT ur.id AS grant_id, ur.admin_id, ro.key AS role_key,
           array_agg(rp.permission_key ORDER BY rp.permission_key)
             FILTER (WHERE rp.permission_key IN ('cases.read', 'cases.claim', 'cases.assign',
                                                 'reports.read', 'reports.action')) AS held,
           bool_or(rp.permission_key NOT IN ('cases.read', 'cases.claim', 'cases.assign',
                                             'reports.read', 'reports.action')
                   AND 'city'::scope_kind_t = ANY (p.allowed_scopes)) AS keeps_city
      FROM admin_user_roles ur
      JOIN admin_roles ro ON ro.id = ur.role_id
      JOIN admin_role_permissions rp ON rp.role_id = ur.role_id
      JOIN admin_permissions p ON p.key = rp.permission_key
     WHERE ur.scope_kind = 'city'
       AND ur.revoked_at IS NULL
       AND (ur.expires_at IS NULL OR ur.expires_at > now())
     GROUP BY ur.id, ur.admin_id, ro.key
    HAVING bool_or(rp.permission_key IN ('cases.read', 'cases.claim', 'cases.assign',
                                         'reports.read', 'reports.action'))
     ORDER BY ro.key, ur.id
  LOOP
    IF r.keeps_city THEN
      RAISE NOTICE 'P-1043 (TRX-819): city grant % (admin %, role %) holds %; another permission of the role still allows city: kept',
        r.grant_id, r.admin_id, r.role_key, array_to_string(r.held, ', ');
    ELSE
      v_blocking := v_blocking + 1;
      RAISE NOTICE 'P-1043 (TRX-819): city grant % (admin %, role %) holds %; every permission of the role loses city: blocks this migration',
        r.grant_id, r.admin_id, r.role_key, array_to_string(r.held, ', ');
    END IF;
  END LOOP;
  IF v_blocking > 0 THEN
    RAISE EXCEPTION 'P-1043 (TRX-819): % live city-scoped grant(s) of a role whose every permission loses city (see the notices); revoke or re-scope them before this migration',
      v_blocking;
  END IF;
END $$;

UPDATE admin_permissions
   SET allowed_scopes = array_remove(allowed_scopes, 'city'::scope_kind_t)
 WHERE key IN ('cases.read', 'cases.claim', 'cases.assign', 'reports.read', 'reports.action')
   AND 'city'::scope_kind_t = ANY (allowed_scopes);
