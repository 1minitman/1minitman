-- 0234 · MOD-08-API-followup-reaction-set (P-0805; TRX-580; GAP-MOD08-09), as ruled by
-- api-coordinator on 21 Dec 2026 (renumbered from 0231 on 22 Dec 2026). Phase: expand; one seed.
--
-- The chat reaction picker's emoji (board D9) had no key, so the API took any 1-16 characters.
-- `chat.reaction_set` (json, public) holds the owner's list (an array of strings). It is seeded
-- unset (null): while unset the API accepts one emoji grapheme and nothing else, and once an
-- admin sets it (A24, no migration) only its emoji. Groups keep their own `groups.reaction_set`
-- (0158), which refuses every reaction while unset.
--
-- Safe to run a second time.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, group_key) VALUES
 ('chat.reaction_set','null','json','The emoji members may react with in chats (an array of strings); while not set, any single emoji',true,'GAP-MOD08-09','chat')
ON CONFLICT (key) DO NOTHING;
