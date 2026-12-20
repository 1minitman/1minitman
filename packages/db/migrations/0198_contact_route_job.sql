-- 0198 · MOD-14-API-followup-submission-routing (P-0640; TRX-424; MOD-14 plan rule 17;
-- GAP-MOD14-31; TRX-064; api-coordinator 16 Dec 2026). Phase: expand; a CHECK and catalogue data.
--
-- 1. `ck_support_messages_visitor`: a message by a website visitor (author kind 'visitor', added
--    by 0199 in its own file: the README's rule for a new enum value) names no member and no
--    admin. It compares `author_kind::text`, so it holds before 0199 adds the value.
-- 2. `contact.route_submissions`: the worker job that routes a stored website submission (a
--    `support` submission to a `web_form` ticket; a safety report to a `safety` ticket and, when
--    urgent, anonymous or held, a `safety_escalation` case). The public API only commits the row:
--    its login writes no ticket, message or case (row-level security, 0139; coordinator, 16 Dec
--    2026). Every minute, so an urgent report reaches A14 well inside its 60-minute SLA (rule 16);
--    not destructive, may be run now. Seeded as 0164 seeds `web_uploads.scan` (row, then the cron
--    only where none is set).
--
-- Run notes
--   * The CHECK never uses the enum literal 'visitor' (it compares text), so it is valid before
--     0199 adds the value; the value is first written by the job, after both files.
--   * Safe to run a second time: ON CONFLICT DO NOTHING keeps a row already edited, and the cron
--     UPDATE leaves a set cron alone.
--   * app_worker already reads and writes contact_submissions, support_tickets, support_messages
--     and moderation_cases (roles.sql's blanket grants; BYPASSRLS): no roles change.
--   * Down: delete the job row and drop the CHECK.


DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_support_messages_visitor') THEN
    ALTER TABLE support_messages ADD CONSTRAINT ck_support_messages_visitor
      CHECK (author_kind::text <> 'visitor'
             OR (author_user_id IS NULL AND author_admin_id IS NULL));
  END IF;
END $$;

INSERT INTO worker_jobs (name, schedule, description, module, run_now_allowed, is_destructive, is_active, source_ref, cron) VALUES
 ('contact.route_submissions','every minute','Route new website submissions: a support ticket, and the trust and safety case of a safety report (plan rule 17)','A29', true,false,true,'TRX-424; TRX-064; P-0640', NULL)
ON CONFLICT (name) DO NOTHING;

UPDATE worker_jobs SET cron = '* * * * *' WHERE name = 'contact.route_submissions' AND cron IS NULL;
