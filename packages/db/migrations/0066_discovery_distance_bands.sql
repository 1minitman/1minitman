-- 0066 · MOD-07-API-02 (P-0428; TRX-233, GAP-MOD07-12). Phase: expand; data only.
--
-- The deck's cards show a distance band, never a distance (MOD-07 rule 15). GAP-MOD07-12 left the
-- bands' values to a public config list: `discovery.distance_bands_km`, ascending upper bounds in
-- km. A card names the smallest band that holds the coarse distance ("5"), or the last band with a
-- plus ("100+") past it. Public: the app shows the same bands in its copy. Group `discovery`, as
-- 0062 gave the other discovery keys.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse the row (as for 0007).
--   * Safe to run a second time: ON CONFLICT DO NOTHING keeps a value an editor has already set.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, group_key) VALUES
  ('discovery.distance_bands_km', '[2, 5, 10, 25, 50, 100]', 'json',
   'Distance bands on a spec card, ascending upper bounds in km; past the last a card shows "<last>+" (rule 15)',
   true, 'GAP-MOD07-12; TRX-233', 'discovery')
ON CONFLICT (key) DO NOTHING;

-- Rule 17's "Opening soon {waitlist_count}" for the international tab: the member API may not read
-- waitlist_entries (personal data; roles.sql revokes it from app_api), so this function returns
-- the count only: confirmed, invited or notified entries outside the given country. SECURITY
-- DEFINER with the search path pinned (pg_temp last, the table qualified), as app_env() in 0042;
-- execute is granted to app_api in roles.sql and to nobody else.
CREATE OR REPLACE FUNCTION waitlist_count_outside(p_country iso_country) RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp AS $$
  SELECT count(*)::int FROM public.waitlist_entries
   WHERE status IN ('confirmed', 'invited', 'notified') AND country IS DISTINCT FROM p_country;
$$;
COMMENT ON FUNCTION waitlist_count_outside(iso_country) IS 'Waitlist entries (confirmed, invited, notified) outside a country: the international tab''s opening-soon count (MOD-07 rule 17, P-0428). A count only; the member API cannot read waitlist_entries.';
REVOKE EXECUTE ON FUNCTION waitlist_count_outside(iso_country) FROM PUBLIC;
