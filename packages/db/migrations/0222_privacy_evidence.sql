-- 0222 · MOD-16-API-followup, privacy request evidence (P-0759; TRX-536; GAP-MOD16-58), as ruled by
-- api-coordinator on 21 Dec 2026. Phase: expand.
--
-- MOD-16 rule 28 ("birth-date rectification is done only from a privacy request, with evidence and
-- approval") and A36's identity checklist need files on a privacy request
-- (`privacy_requests.evidence_media_ids`, 0001), but no admin upload exists and `media_assets`
-- must have a member owner. The evidence therefore has its own table, owned by the request, never
-- by a member (Q1): it is never in the member's media, gallery or export (GAP-MOD16-61), and the
-- member evidence purge (0114, `evidence_purge_unreferenced`) never sees it.
--
-- Files go to the private quarantine bucket by a signed PUT, are checked on complete, and
-- `privacy_evidence.process` stores a clean copy (images re-encoded, metadata stripped) in
-- `originals` at `storage_key`, as `media.process` does for member evidence. Only holders of
-- `privacy.requests` open it, through an audited 5-minute link (Q5).
--
-- Retention (Q4b): attached evidence is deleted `privacy.evidence_retention_days` (90, proposed;
-- GAP-MOD16-60, legal confirmation) after the request is completed, rejected or withdrawn, and
-- unattached evidence after `media.evidence_unattached_days`, both by `retention.purge`, legal holds
-- kept. A purge deletes the file and keeps the row as `deleted` (no hash), so the request's list and
-- the audit rows keep their ids.
--
-- Run notes
--   * Grants are in roles.sql (app_api none; no DELETE for anyone: a purge is a status change).
--   * The remote_config row is a plain seed (DO NOTHING on conflict); safe to run again.

CREATE TABLE IF NOT EXISTS privacy_evidence (
  id           uuid PRIMARY KEY DEFAULT uuid_v7(),
  request_id   uuid NOT NULL REFERENCES privacy_requests(id) ON DELETE RESTRICT,
  storage_key  text NOT NULL UNIQUE,
  mime_type    text NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp',
                                                  'image/heic', 'application/pdf')),
  bytes        integer NOT NULL CHECK (bytes > 0),
  sha256       text CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  status       text NOT NULL DEFAULT 'quarantine'
               CHECK (status IN ('quarantine', 'processing', 'active', 'rejected', 'deleted')),
  uploaded_by  uuid REFERENCES admin_users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  deleted_at   timestamptz,
  CONSTRAINT ck_privacy_evidence_key CHECK (storage_key = 'privacy/' || request_id || '/' || id),
  CONSTRAINT ck_privacy_evidence_deleted CHECK ((status = 'deleted') = (deleted_at IS NOT NULL)),
  CONSTRAINT ck_privacy_evidence_hash CHECK (status = 'deleted' OR sha256 IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_privacy_evidence_request ON privacy_evidence (request_id, created_at);
CREATE INDEX IF NOT EXISTS idx_privacy_evidence_live ON privacy_evidence (created_at)
  WHERE status <> 'deleted';
COMMENT ON TABLE privacy_evidence IS
  'Files an admin attached to a privacy request (rule 28 evidence; P-0759): owned by the request, '
  'opened only under privacy.requests (audited), purged privacy.evidence_retention_days after the '
  'request closes. PII: sensitive (identity documents).';

-- The member API login never reads it; the admin API and the worker bypass row security.
ALTER TABLE privacy_evidence ENABLE ROW LEVEL SECURITY;

-- A request lists only its own processed evidence. Ids already listed stay when their file is
-- purged; only an id being added is checked.
CREATE OR REPLACE FUNCTION privacy_evidence_ids_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  v_added uuid[];
BEGIN
  SELECT coalesce(array_agg(DISTINCT x), '{}') INTO v_added
    FROM unnest(NEW.evidence_media_ids) AS x
   WHERE TG_OP = 'INSERT' OR NOT (x = ANY (OLD.evidence_media_ids));
  IF cardinality(v_added) = 0 THEN RETURN NEW; END IF;
  IF cardinality(NEW.evidence_media_ids) <> (SELECT count(DISTINCT x) FROM unnest(NEW.evidence_media_ids) x) THEN
    RAISE EXCEPTION 'privacy evidence: an id is listed twice' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (
    SELECT 1 FROM unnest(v_added) AS x
     WHERE NOT EXISTS (SELECT 1 FROM privacy_evidence e
                        WHERE e.id = x AND e.request_id = NEW.id AND e.status = 'active')
  ) THEN
    RAISE EXCEPTION 'privacy evidence: only this request''s processed evidence can be listed'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_privacy_evidence_ids ON privacy_requests;
CREATE TRIGGER trg_privacy_evidence_ids
  BEFORE INSERT OR UPDATE OF evidence_media_ids ON privacy_requests
  FOR EACH ROW EXECUTE FUNCTION privacy_evidence_ids_guard();

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('privacy.evidence_retention_days', '90', 'int',
   'Days after a privacy request is completed, rejected or withdrawn that its evidence files are deleted by retention.purge (legal holds keep them); proposed, pending legal confirmation (GAP-MOD16-60)',
   false, 'TRX-536; P-0759; GAP-MOD16-60', 1, 3650, 'days', 'privacy')
ON CONFLICT (key) DO NOTHING;

INSERT INTO worker_jobs (name, schedule, description, module, run_now_allowed, is_destructive, is_active, source_ref, cron) VALUES
 ('privacy_evidence.process', 'on upload complete',
  'Clean a privacy request''s evidence upload (images re-encoded, metadata stripped) into originals and delete the raw upload',
  'A36', false, false, true, 'TRX-536; P-0759', NULL)
ON CONFLICT (name) DO NOTHING;
