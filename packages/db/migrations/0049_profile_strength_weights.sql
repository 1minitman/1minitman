-- MOD-04-API-01 (P-0384; TRX-069, TRX-200; GAP-MOD04-03).
--
-- Profile strength (D14) is scored from per-element weights the owner sets in A31 (TRX-069); no
-- formula is invented. The API recomputes `profiles.profile_strength` on every profile write.
--
-- 1. remote_config `profile.strength_weights`: the weights TRX-069 recorded (sum 100). Elements:
--    photos, bio, prompts, specs, voice_prompt, vibes, languages. PLACEHOLDER until the owner
--    confirms them (coordinator, 12 Dec 2026); edited in A31 like any other key.
--
-- Run notes
--   * Additive; safe on a live database. ON CONFLICT keeps a value already edited in A31.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref) VALUES
  ('profile.strength_weights',
   '{"photos":40,"bio":15,"prompts":15,"specs":15,"voice_prompt":5,"vibes":5,"languages":5}',
   'json',
   'Weights per profile element for profiles.profile_strength (sum 100); scoring in TRX-069',
   false,
   'D14, TRX-069')
ON CONFLICT (key) DO NOTHING;
