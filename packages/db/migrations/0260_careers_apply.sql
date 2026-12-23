-- 0260 · MOD-15-API-09 part a (P-0859; TRX-633), as ruled by api-coordinator on 24 Dec 2026.
-- Phase: expand; one config seed and one function, no table change.
--
-- 1. `web_uploads.mime_types.cv`: a job application's CV is a PDF or a Word (DOCX) document, as
--    `web_uploads`' CHECK already allows for the `cv` purpose; server-only, admin-editable (it can
--    only narrow what the CHECK takes). The size cap is the shared `web_uploads.max_bytes`.
-- 2. `submit_job_application(...)`: `POST /public/v1/careers/{id}/apply` as the member and public
--    API login, which holds nothing on `careers_jobs` or `job_applications` (0155). In one call:
--      * `job_closed` unless the job is live (published, or a newer draft still live at its
--        snapshot, B2) and `closes_at` has not passed ([WEB W30]);
--      * `duplicate_recent` when the same address (case-insensitive) applied to the same job in
--        the last 30 days (MOD-15 rule 20; `idx_job_apps_dedupe`);
--      * `upload_not_clean` unless the CV is an unattached `cv` upload whose scan is `clean` (rule
--        20: in production the placeholder scanner never marks one clean, GAP-MOD14-37);
--      * otherwise the application is written (`received`, the two consents, its `locale`) and the
--        CV attached to it, and the function answers the new id and `J-n` reference with the
--        address the hiring notice goes to (`hiring_manager_email`, else `apply_email`, Q4; null
--        when the job has neither). Nothing else of the job is returned.
--    Malformed input is refused whole (22023). SECURITY DEFINER, search_path pinned, EXECUTE
--    revoked from PUBLIC and granted to the member API only (guarded; roles.sql repeats it).
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse the new row (as for 0007).
--   * Safe to run a second time.
--   * Down: DROP FUNCTION submit_job_application(uuid, uuid, jsonb, uuid); DELETE FROM remote_config
--     WHERE key = 'web_uploads.mime_types.cv'.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('web_uploads.mime_types.cv',
   '["application/pdf","application/vnd.openxmlformats-officedocument.wordprocessingml.document"]',
   'json', 'Media types a job application CV may have; another type is refused (415)',
   false, 'TRX-633; P-0859; [WEB W30]', NULL, NULL, NULL, 'forms')
ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION submit_job_application(
  p_id uuid, p_job_id uuid, p_input jsonb, p_cv_upload_id uuid)
RETURNS TABLE (outcome text, reference text, notify_email text, role text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_job careers_jobs%ROWTYPE;
  v_email text;
  v_upload web_uploads%ROWTYPE;
  v_reference text;
BEGIN
  IF p_id IS NULL OR p_job_id IS NULL OR p_cv_upload_id IS NULL OR p_input IS NULL
     OR jsonb_typeof(p_input) <> 'object'
     OR jsonb_typeof(p_input -> 'full_name') <> 'string'
     OR jsonb_typeof(p_input -> 'email') <> 'string'
     OR jsonb_typeof(p_input -> 'locale') <> 'string'
     OR jsonb_typeof(p_input -> 'consent_future_roles') <> 'boolean' THEN
    RAISE EXCEPTION 'invalid' USING ERRCODE = '22023';
  END IF;
  v_email := lower(btrim(p_input ->> 'email'));

  -- Locked, so two sends of one form are checked one after the other (rule 20).
  SELECT * INTO v_job FROM public.careers_jobs WHERE id = p_job_id FOR UPDATE;
  -- A job that sends applicants to an external page (apply_method 'external_url') takes none here.
  IF NOT FOUND OR NOT (v_job.status = 'published' OR v_job.live_revision_id IS NOT NULL)
     OR v_job.status = 'archived' OR v_job.closes_at IS NULL OR v_job.closes_at <= now()
     OR v_job.apply_method <> 'internal_form' THEN
    RETURN QUERY SELECT 'job_closed'::text, NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;

  -- Rule 20: one application per address and job in 30 days.
  IF EXISTS (SELECT 1 FROM public.job_applications a
              WHERE a.job_id = p_job_id AND lower(a.email::text) = v_email
                AND a.created_at > now() - interval '30 days') THEN
    RETURN QUERY SELECT 'duplicate_recent'::text, NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;

  SELECT * INTO v_upload FROM public.web_uploads WHERE id = p_cv_upload_id FOR UPDATE;
  IF NOT FOUND OR v_upload.purpose <> 'cv' OR v_upload.scan_status <> 'clean'
     OR v_upload.attached_to_id IS NOT NULL THEN
    RETURN QUERY SELECT 'upload_not_clean'::text, NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;

  INSERT INTO public.job_applications
    (id, job_id, full_name, email, phone, links, cv_upload_id, cover_note, current_location,
     right_to_work, heard_from, consent_future_roles, consent_at, locale)
  VALUES
    (p_id, p_job_id, p_input ->> 'full_name', v_email, p_input ->> 'phone',
     coalesce(ARRAY(SELECT jsonb_array_elements_text(
       CASE WHEN jsonb_typeof(p_input -> 'links') = 'array' THEN p_input -> 'links'
            ELSE '[]'::jsonb END)), '{}'),
     p_cv_upload_id, p_input ->> 'cover_note', p_input ->> 'current_location',
     p_input ->> 'right_to_work', p_input ->> 'heard_from',
     (p_input ->> 'consent_future_roles')::boolean, now(), (p_input ->> 'locale')::app_locale)
  RETURNING job_applications.reference INTO v_reference;

  UPDATE public.web_uploads
     SET attached_to_type = 'job_applications', attached_to_id = p_id
   WHERE id = p_cv_upload_id;

  RETURN QUERY SELECT 'submitted'::text, v_reference,
                      coalesce(v_job.hiring_manager_email, v_job.apply_email)::text, v_job.title;
END;
$$;
REVOKE ALL ON FUNCTION submit_job_application(uuid, uuid, jsonb, uuid) FROM PUBLIC;
COMMENT ON FUNCTION submit_job_application(uuid, uuid, jsonb, uuid) IS
  'P-0859 (TRX-633, MOD-15 rule 20): a website job application. job_closed unless the job is live, open and applied for on the site (apply_method internal_form); duplicate_recent for the same address and job within 30 days; upload_not_clean unless the CV is an unattached, clean cv upload; else the application is written, the CV attached, and the reference and hiring-notice address (hiring_manager_email, else apply_email) returned. Member API only (the route runs the public form pipeline first).';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    GRANT EXECUTE ON FUNCTION submit_job_application(uuid, uuid, jsonb, uuid) TO app_api;
  END IF;
END $$;

-- `applications.manage` (coordinator ruling of 24 Dec 2026, review of #884): reading the list stays
-- `applications.read`; changing an application's status or notes is a write, and opening its CV a
-- sensitive reveal, so both take this key, each with a reason and an audit row. The catalogue had no
-- applications write key. Held by `super_admin` (MOD-17 rule 25: it holds every permission) and by
-- `admin`, the one system role that holds `applications.read`.
INSERT INTO admin_permissions
  (key, domain, description, is_sensitive, requires_reason, requires_approval, requires_reauth)
VALUES
  ('applications.manage', 'content', 'Change job applications (status, notes) and open their CVs',
   true, true, false, false)
ON CONFLICT (key) DO NOTHING;

INSERT INTO admin_role_permissions (role_id, permission_key)
SELECT id, 'applications.manage' FROM admin_roles WHERE key IN ('super_admin', 'admin')
ON CONFLICT DO NOTHING;
