-- 0058 · MOD-04-API-followup-variant-url-signer (P-0407; TRX-219; GAP-MOD05-14, coordinator
-- 12 Dec 2026): how long a signed GET of a processed media rendition lives.
--
-- `media.variant_url_ttl_seconds` is read each time the API signs a rendition in the variants
-- bucket: the member's own slots in `GET /v1/me` and the media answers use it as it is; console
-- reads use at most 300 seconds whatever it says ([ADM A01], enforced in code). 300 is the
-- console's limit, a safe start for members; admins may change it in A31 within 60 to 3600. Not
-- public: clients read the expiry from each URL's `url_expires_at`.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse this row (as for 0007).
--   * Safe to run a second time.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('media.variant_url_ttl_seconds', '300', 'int', 'Seconds a signed link to a processed photo, clip or voice rendition lives (console links at most 300)', false, 'ADMIN A01, TRX-219', 60, 3600, 'seconds', 'presence')
ON CONFLICT (key) DO NOTHING;
