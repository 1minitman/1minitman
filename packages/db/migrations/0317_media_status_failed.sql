-- 0317 · Media pipeline terminal state (P-1054; TRX-830; survey row M4), as planned with
-- api-coordinator on 26 Dec 2026. Phase: expand; an enum value.
--
-- `media_status_t` gains 'failed': a member upload `media.process` gave up on after
-- `media.process.max_attempts` attempts (0318), so the poller stops sending it and the member app
-- shows a failed tile instead of an endless "checking". In its own file, as the migrations README
-- requires of a new enum value: the migrator runs each file as one transaction, and a value added
-- there cannot be used in it. 0318 (the attempt columns, the keys) and the worker are its users;
-- no row takes the value before the worker that writes it is deployed.
--
-- Run notes
--   * Safe to run a second time (IF NOT EXISTS).
--   * Down: none; an enum value cannot be dropped (expand only), and no row uses it until the
--     worker gives up on an upload.

ALTER TYPE media_status_t ADD VALUE IF NOT EXISTS 'failed';
