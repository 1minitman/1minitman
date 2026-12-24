-- 0250_site_publish_pipeline.sql: the website publish pipeline's outbox and schedules
-- (MOD-15-WRK-01a, P-0853, TRX-627; coordinator rulings of 22 Dec 2026).
--
-- `cms_publish_runs` becomes the outbox between a publish and the `site.publish` job. The admin
-- API cannot write the queue (pg-boss) and `job_run_requests` needs an admin and refuses
-- `site.publish` (not run-now), so a publish, an unpublish, or an applied redirect or site-setting
-- change inserts a `queued` run in its own transaction, and the worker picks queued runs up within
-- a minute, building once for all of them.
--
-- 1. `status` gains `queued` (first in the list). A queued run has no `finished_at` yet.
-- 2. `queued_at`: when the run was queued. `started_at` keeps its default and is set again when
--    the worker picks the run up, so it reads as the start of the pipeline once the run has left
--    `queued`; while queued it equals `queued_at`.
-- 3. `trigger`: what queued the run (publish, unpublish, schedule, rebuild, settings).
-- 4. One queued site-wide run at a time (`entity_type = 'site'`): `content.schedule` and
--    `site.rebuild` queue with ON CONFLICT DO NOTHING against it.
-- 5. Cron: `content.schedule` and `site.publish` every minute; `site.rebuild` every five minutes,
--    which queues a rebuild only when a section window has passed or no build succeeded for a day
--    (so "daily and at section windows" holds within five minutes). Guarded, as 0007 and 0008 do.
--
-- No grant changes: the admin API and the worker already read and write `cms_publish_runs`
-- (roles.sql); the member API has nothing on it (0155).

ALTER TABLE cms_publish_runs
  DROP CONSTRAINT cms_publish_runs_status_check,
  DROP CONSTRAINT cms_publish_runs_check;

ALTER TABLE cms_publish_runs
  ADD COLUMN queued_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN trigger text NOT NULL DEFAULT 'publish'
    CHECK (trigger IN ('publish','unpublish','schedule','rebuild','settings')),
  ADD CONSTRAINT cms_publish_runs_status_check
    CHECK (status IN ('queued','running','succeeded','failed','rolled_back')),
  ADD CONSTRAINT cms_publish_runs_check
    CHECK (status IN ('queued','running') OR finished_at IS NOT NULL),
  ADD CONSTRAINT cms_publish_runs_queued_open
    CHECK (status <> 'queued' OR finished_at IS NULL);

CREATE INDEX idx_cms_runs_queued ON cms_publish_runs (queued_at, id) WHERE status = 'queued';
CREATE UNIQUE INDEX uq_cms_runs_queued_site ON cms_publish_runs (entity_id)
  WHERE status = 'queued' AND entity_type = 'site';

COMMENT ON COLUMN cms_publish_runs.queued_at IS 'P-0853 (TRX-627): when the run was queued (publish, unpublish, schedule, rebuild or an applied settings change); started_at is set again when site.publish picks it up.';
COMMENT ON COLUMN cms_publish_runs.trigger IS 'P-0853 (TRX-627): what queued the run. entity_type site marks a site-wide run (schedule, rebuild), one queued at a time.';

UPDATE worker_jobs SET cron = '* * * * *'   WHERE name = 'content.schedule' AND cron IS NULL;
UPDATE worker_jobs SET cron = '* * * * *'   WHERE name = 'site.publish'     AND cron IS NULL;
UPDATE worker_jobs SET cron = '*/5 * * * *' WHERE name = 'site.rebuild'     AND cron IS NULL;
UPDATE worker_jobs
   SET schedule = 'on publish (queued runs picked up within a minute)'
 WHERE name = 'site.publish' AND schedule = 'on publish';
