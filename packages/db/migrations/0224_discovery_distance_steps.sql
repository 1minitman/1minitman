-- 0224 · MOD-07-API-followup-distance-steps (P-0777; TRX-552, GAP-MOD07-06). Phase: expand; data only.
--
-- D1's scarcity card says "Widen to 25 km": GAP-MOD07-06 left the suggested radius to a public
-- config list, `discovery.distance_steps_km`, ascending radii in km. The deck suggests the
-- smallest step above the member's saved distance, or none at or past the last. The values are a
-- proposal accepted by the coordinator (21 Dec 2026), tunable in A24 like the other discovery
-- keys; unlike the card bands (0066) they reach the preferences' 500 km. Public: the app shows the
-- suggestion. Group `discovery`, as 0062 and 0066 gave the other discovery keys.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse the row (as for 0007 and 0066).
--   * Safe to run a second time: ON CONFLICT DO NOTHING keeps a value an editor has already set.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, group_key) VALUES
  ('discovery.distance_steps_km', '[10, 25, 50, 100, 200, 500]', 'json',
   'Radii the scarcity card offers to widen to, ascending, in km within 1–500; the deck suggests the smallest above the member''s distance (rule 16)',
   true, 'GAP-MOD07-06; TRX-552', 'discovery')
ON CONFLICT (key) DO NOTHING;
