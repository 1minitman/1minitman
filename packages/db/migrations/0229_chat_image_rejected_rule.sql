-- 0229 · MOD-08-WRK-followup-messaging-media (P-0804; TRX-579; GAP-MOD08-58), as ruled by
-- api-coordinator on 21 Dec 2026. Phase: expand; data only.
--
-- `media.process` now handles the messaging upload kinds (0228, P-0803). A chat image that image
-- moderation rejects is simply unusable (it was never sent), with no moderation case, but the
-- rejection is recorded as a hit of this rule, so repeated rejections feed the pattern (velocity)
-- rules an admin builds on top. A flagged image (the severe categories) opens a media_review case,
-- exactly as a profile photo does, and records no hit here.
--
-- The rule is a `classifier` rule: it has no pattern, so the text matchers never run it (their
-- `isTextRule` takes keyword and regex only), and it applies to the chat surface `message`. Its
-- action is `flag`, never `auto_restrict`: a single rejected image must not restrict anyone; only
-- pattern rules may escalate. Admins tune it in A-rules like any other rule.
--
-- Run notes
--   * A plain seed (DO NOTHING on conflict); safe to run again. An admin's edits are kept.

INSERT INTO abuse_rules (key, name, kind, pattern, applies_to, action, is_active) VALUES
  ('chat_image_rejected', 'Chat image rejected by image moderation', 'classifier', NULL,
   '{message}', 'flag', true)
ON CONFLICT (key) DO NOTHING;
