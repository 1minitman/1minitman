-- 0199 · MOD-14-API-followup-submission-routing (P-0640; TRX-424; api-coordinator 16 Dec 2026).
-- Phase: expand; an enum value.
--
-- `author_kind_t` gains 'visitor': the author of a ticket message a website visitor wrote (a
-- routed contact form or safety report), who is neither a member nor staff. In its own file, as
-- the migrations README requires of a new enum value: the migrator runs each file as one
-- transaction, and a value added there cannot be used in it. 0198's `ck_support_messages_visitor`
-- compares the text, so it was valid before this file; the routing job (0198) is the value's only
-- writer, and it first runs after both files.
--
-- Run notes
--   * Safe to run a second time (IF NOT EXISTS).
--   * Down: none; an enum value cannot be dropped (expand only), and no row uses it until the job
--     runs.

ALTER TYPE author_kind_t ADD VALUE IF NOT EXISTS 'visitor';
