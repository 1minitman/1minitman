-- 0331 · P-1128 (TRX-902; MOD-15-OPS-01): where a website publish run's build lives on the host.
--
-- `site.publish` now builds through a real adapter (a GitHub `workflow_dispatch` of the site-only
-- workflow, then Cloudflare Pages for the deployment, its rollback and the cache purge). A worker
-- that stops mid-build must still know which build and which deployment the run started, so the
-- next run can cancel the build and stale recovery does not lose it: `steps` is written only when a
-- run finishes. Three ids, each written in its own statement as soon as it is known:
--
--   * build_ref: the build the run started (the run reference the workflow carries in its run name
--     and in the Pages commit message `cms:<build_ref>`).
--   * deployment_id: the Pages deployment that build produced.
--   * rolled_back_to: the deployment a failed run rolled the site back to.
--
-- Host identifiers, never secrets or vendor text; at most 100 characters each. The audit trail
-- stays this table (B59): no audit_log row is written by the worker.
--
-- Run notes
--   * Additive: three nullable columns with CHECKs; safe on a live database. Not safe to run a
--     second time (ADD COLUMN), as every column migration.
--   * No grant changes: the admin API and the worker already read and write `cms_publish_runs`
--     (roles.sql, 0250); the member API has nothing on it (0155).
--   * After this file, regenerate packages/db/src/generated/migrations.ts
--     (`pnpm db:migrations-manifest`). No remote_config key.
--   * Down: drop the three columns.

ALTER TABLE cms_publish_runs
  ADD COLUMN build_ref text CHECK (length(build_ref) <= 100),
  ADD COLUMN deployment_id text CHECK (length(deployment_id) <= 100),
  ADD COLUMN rolled_back_to text CHECK (length(rolled_back_to) <= 100);

COMMENT ON COLUMN cms_publish_runs.build_ref IS 'P-1128 (TRX-902): the build site.publish started for this run (the workflow run name "cms <build_ref>" and the Pages commit message "cms:<build_ref>"), written as soon as the build is triggered so a cut-off run can be cancelled. Null: no build started.';
COMMENT ON COLUMN cms_publish_runs.deployment_id IS 'P-1128 (TRX-902): the Cloudflare Pages deployment the build produced, written when it appears. A host identifier, not a secret.';
COMMENT ON COLUMN cms_publish_runs.rolled_back_to IS 'P-1128 (TRX-902): the Pages deployment a failed run rolled the site back to (Q3: the deployment, never the content).';
