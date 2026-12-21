-- 0226 · MOD-08-API-08b, the Direct Spec spam threshold (P-0782; TRX-557; closes GAP-MOD08-32
-- and GAP-MOD08-08's DM part), as ruled by api-coordinator on 21 Dec 2026. Phase: expand; data only.
--
-- MOD-08 rule 18: likely spam lands in the recipient's Filtered list. The API scores each Direct
-- Spec from the sender's own behaviour (account age, sending velocity, how recent requests were
-- answered, a warned or flagged note) and passes the score and the Filtered flag to
-- send_direct_spec() (0089), which already takes both. A request at or above this threshold is
-- Filtered: placement only, it can still be accepted, and the score is never shown to members.
--
-- Run notes
--   * A plain seed (DO NOTHING on conflict); safe to run again.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('dm_request.filter_min_score', '0.7', 'number',
   'Spam score (0 to 1) at or above which a Direct Spec lands in the recipient''s Filtered list instead of Pending (rule 18); 0 Filters every request, 1 only the most likely spam',
   false, 'TRX-557; P-0782; GAP-MOD08-32', 0, 1, 'score', 'chat')
ON CONFLICT (key) DO NOTHING;
