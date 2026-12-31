-- 0368 · MOD-06 (P-1368; TRX-1143; GAP-MOD06-19): the `faces.reconcile` catalogue job, the daily
-- check that the AWS face collection holds no face we do not know about. Phase: expand; data only.
--
-- P-1362 (TRX-1137) and P-1363 (TRX-1138) keep every FaceId the member API indexes on a row
-- (`face_templates`, `liveness_sessions.vendor_face_ref_enc`, `orphan_face_id`) or delete it. One
-- case is left: the database is down when the API holds a FaceId it could neither record nor
-- delete. This job lists the collection (ListFaces), compares it with every FaceId a row holds,
-- and deletes each face no row knows that was indexed more than an hour ago (the index time is
-- the `t<epoch seconds>` ExternalImageId the API sets: a timestamp only, never member data). So
-- the collection never holds an untracked face for more than a day (coordinator, 31 Dec 2026).
--
-- Coordinator rulings (31 Dec 2026): daily at 05:10 UTC, after `erasure.run` (04:40) and the
-- other night jobs, in the `data-destruction` lock group (the worker's code); destructive, so
-- never run on demand; one alert per run that found anything.
--
-- Run notes
--   * Data only; safe on a live database and to run a second time (the job row is kept).
--   * The worker reads the tables it compares through its existing grants: no roles change.
--   * After this file, regenerate packages/db/src/generated/migrations.ts.
--   * Down: DELETE FROM worker_jobs WHERE name = 'faces.reconcile'.

INSERT INTO worker_jobs (name, schedule, description, module, run_now_allowed, is_destructive, is_active, source_ref, cron) VALUES
 ('faces.reconcile', 'daily',
  'Delete faces in the AWS face collection that no row records and that were indexed over an hour ago',
  'A12', false, true, true, 'TRX-1143; P-1368', '10 5 * * *')
ON CONFLICT (name) DO NOTHING;
