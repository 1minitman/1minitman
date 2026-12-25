-- 0289 · MOD-00 follow-up (P-1007; TRX-783; P-0999 group C, part b): the list and page sizes the
-- API coded become admin-managed keys (D1: page sizes go to remote_config). Phase: expand; data only.
--
-- Each key is seeded at the value the code uses today, so nothing changes until an admin edits it.
-- The API reads them through its live settings (P-1003, a snapshot refreshed every 60 s). Bounds
-- (coordinator, 25 Dec 2026): none of these lists uses the ADM 25/50/100 pager, so each is free
-- within 1..100; where the contract caps the list (`.max(n)`), that cap is the ceiling.
--
--   Member pages: chat.page_size 20 (chat list, search, shared media), chat.thread_page_size 30,
--   dm_request.page_size 20, help.page_size 20, meetup.venues_page_size 20 (the default when the
--   client sends no `limit`).
--   Console pages: help.admin_page_size 50 (articles, feedback), meetup.admin_page_size 20 (events,
--   venues; the default when no `limit`), meetup.escalations_page_size 50 (likewise),
--   groups.admin_page_size 20 (A18), support.admin_page_size 50 (A27; D1: STD-06 over MOD-00 §3.4,
--   coordinator, 25 Dec 2026).
--   Console lists: cases.history_items 50 (1..50, the A14 case and A16 appeal details' history; the
--   contract's `.max(50)`), media.history_max 50 (A13), abuse_rules.hits_top_members 20 (1..20,
--   the contract's `.max(20)`), risk.top_members 100 (the A17 Blocks view's blocked_by_many list;
--   the contract's `.max(100)`).
--
-- Left as constants, with the reason: the global search's member over-fetch of 25 (results are
-- cut to [ADM A04]'s 5 per type, so a key would change nothing); A18's members page (TRX-671
-- "pages of 50"); A17's two cross-border "top 100" lists (TRX-289's number).
--
-- Run notes
--   * Data only; safe on a live database and to run a second time (a value an editor set is kept).
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0257.
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts.
--   * Down: delete the keys.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('chat.page_size', '20', 'int',
   'Conversations, search hits or shared media items on one page of a member''s chat',
   false, 'TRX-783', 1, 100, 'items', 'chat'),
  ('chat.thread_page_size', '30', 'int',
   'Messages on one page of a chat thread',
   false, 'TRX-783', 1, 100, 'messages', 'chat'),
  ('dm_request.page_size', '20', 'int',
   'DM requests on one page of a member''s pending or Filtered list',
   false, 'TRX-783', 1, 100, 'requests', 'chat'),
  ('help.page_size', '20', 'int',
   'Help articles on one page of the member help centre (the search has no index, so keep it small)',
   false, 'TRX-783', 1, 100, 'articles', 'support'),
  ('meetup.venues_page_size', '20', 'int',
   'Venues on one page of the venue search when the app asks for no size',
   false, 'TRX-783', 1, 100, 'venues', 'safety'),
  ('help.admin_page_size', '50', 'int',
   'Help articles or feedback rows on one page of the console',
   false, 'TRX-783', 1, 100, 'rows', 'support'),
  ('meetup.admin_page_size', '20', 'int',
   'Meet-ups or venues on one page of the console when the console asks for no size',
   false, 'TRX-783', 1, 100, 'rows', 'safety'),
  ('meetup.escalations_page_size', '50', 'int',
   'Escalations on one page of the safety desk queue when the console asks for no size',
   false, 'TRX-783', 1, 100, 'rows', 'safety'),
  ('groups.admin_page_size', '20', 'int',
   'Groups on one page of the console''s groups list',
   false, 'TRX-783', 1, 100, 'rows', 'groups'),
  ('support.admin_page_size', '50', 'int',
   'Tickets on one page of the console''s support queue',
   false, 'TRX-783', 1, 100, 'rows', 'support'),
  ('cases.history_items', '50', 'int',
   'Moderation actions shown in a member''s history on a case or appeal detail',
   false, 'TRX-783', 1, 50, 'actions', 'safety'),
  ('media.history_max', '50', 'int',
   'Moderation actions shown on a media item''s detail',
   false, 'TRX-783', 1, 100, 'actions', 'presence'),
  ('abuse_rules.hits_top_members', '20', 'int',
   'Members listed as the top hits on an abuse rule''s detail',
   false, 'TRX-783', 1, 20, 'members', 'safety'),
  ('risk.top_members', '100', 'int',
   'Members listed in the Blocks view as blocked by many',
   false, 'TRX-783', 1, 100, 'members', 'safety')
ON CONFLICT (key) DO NOTHING;
