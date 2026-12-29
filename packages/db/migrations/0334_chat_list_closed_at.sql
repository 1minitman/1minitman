-- 0334 · P-1145 (TRX-919; P-1137 load survey, chats list p95 584 ms at one user): `v_chat_list`
-- filters `c.closed_at IS NULL` instead of `c.state <> 'closed'`.
--
-- The two are the same rows: `conversations` CHECKs `(state = 'closed') = (closed_at IS NOT NULL)`
-- (migration 0001). But `state <> 'closed'` is also the predicate of the partial unique index
-- `uq_conv_live_pair`, and under the member read policy (`app_current_user_id() IN (user_a,
-- user_b)`, 0071) the planner costs a full scan of that index as nearly free and drives the chats
-- list from it, filtering every live conversation (80,166 of 80,170 on the 50,000-member load
-- database; about 69,000 buffers). With `closed_at IS NULL` it starts from the member's own
-- `conversation_participants` rows and reads each conversation by its key (775 buffers). Same
-- columns, still `security_invoker`, same policies; CREATE OR REPLACE keeps the view's grants.

CREATE OR REPLACE VIEW v_chat_list WITH (security_invoker = true) AS
SELECT cp.user_id, c.id AS conversation_id, c.kind, c.state,
       CASE WHEN c.user_a = cp.user_id THEN c.user_b ELSE c.user_a END AS other_user_id,
       p.nickname AS other_nickname, pm.media_id AS other_main_photo_id,
       c.last_message_at, c.last_message_preview, cp.unread_count, cp.holds_slot, cp.muted_until, cp.read_only_reason
FROM conversation_participants cp
JOIN conversations c ON c.id = cp.conversation_id AND c.closed_at IS NULL
LEFT JOIN profiles p ON p.user_id = CASE WHEN c.user_a = cp.user_id THEN c.user_b ELSE c.user_a END
LEFT JOIN profile_media pm ON pm.user_id = p.user_id AND pm.is_main
WHERE cp.hidden_at IS NULL AND cp.archived_at IS NULL;

COMMENT ON VIEW v_chat_list IS 'D8 Chats list rows (order by last_message_at DESC, keyset paginated). Live conversations are `closed_at IS NULL`, not `state <> ''closed''`: the same rows by the conversations CHECK, but the latter matches uq_conv_live_pair''s predicate and the planner then scans every live conversation under RLS (P-1145, migration 0334).';
