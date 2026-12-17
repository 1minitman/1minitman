-- MOD-11-WRK-followup-email-layouts (P-0339; GAP-MOD11-70, GAP-MOD11-05). Phase: expand; data only.
--
-- The shared e-mail layout of board NT3 (hand-written table HTML; the owner's decision of
-- 11 Dec 2026) reads these when delivery sends an e-mail:
--
-- 1. Four config keys, not public (only delivery reads them), each a string, empty here:
--    `email.footer.legal_name`, `email.footer.registration` and `email.footer.address`, the
--    business's legal line at the foot of every e-mail, which the owner sets in hosted config
--    (PLACEHOLDER, GAP-MOD11-70: the values never go into this public repository); and
--    `email.logo_url`, the hosted logo, empty until a hosted logo exists (owner item). While a
--    value is empty the layout leaves that piece out: the legal line needs all three.
-- 2. Two strings in en, the board's own wording: the footer's safety line and the label of the
--    button that opens a template's web link. The same text is in packages/i18n en.json.
--
-- ON CONFLICT DO NOTHING keeps any value an editor or the owner has already set.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref) VALUES
  ('email.footer.legal_name', '""', 'string', 'The business''s legal name in every e-mail''s footer (board NT3). Set in hosted config only; empty leaves the legal line out (GAP-MOD11-70)', false, 'NT3; GAP-MOD11-70'),
  ('email.footer.registration', '""', 'string', 'The business''s registration as it is to read in every e-mail''s footer (board NT3). Set in hosted config only; empty leaves the legal line out (GAP-MOD11-70)', false, 'NT3; GAP-MOD11-70'),
  ('email.footer.address', '""', 'string', 'The business''s postal address in every e-mail''s footer (board NT3). Set in hosted config only; empty leaves the legal line out (GAP-MOD11-70)', false, 'NT3; GAP-MOD11-70'),
  ('email.logo_url', '""', 'string', 'The https URL of the logo in the e-mail header (board NT3); empty shows the name in text. Owner item: the hosted logo', false, 'NT3')
ON CONFLICT (key) DO NOTHING;

INSERT INTO i18n_strings (key, locale, value, status, is_icu, description) VALUES
  ('email.safety_line', 'en', '1minitman never asks for your password or card details by email.', 'published', false, 'The safety line in every e-mail''s footer (board NT3)'),
  ('email.cta.open', 'en', 'Open 1minitman', 'published', false, 'The button that opens a template''s web link in an e-mail (board NT3)')
ON CONFLICT (key, locale) DO NOTHING;
