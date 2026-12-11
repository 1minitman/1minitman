-- MOD-01-API-followup-invite-copy-args (P-0307; TRX-176, GAP-MOD11-05). Phase: expand; data only.
--
-- N37, the staff invite, says "{name} invited you to the 1minitman admin console". An invite from
-- the console names the admin who asked for it; the first admins, invited by the bootstrap, have
-- no such admin, so their `name` is this copy, read by the bootstrap from i18n_strings. Without a
-- `name` the e-mail failed to render. The same text is in packages/i18n en.json
-- (`ARGUMENT_COPY`). Provisional: it goes to the owner's copy review with the other N37 copy.
-- ON CONFLICT DO NOTHING keeps any value an editor or an earlier import has set.

INSERT INTO i18n_strings (key, locale, value, status, is_icu, description) VALUES
  ('n37.inviter.team', 'en', 'The 1minitman team', 'published', false, 'N37 {name} when the bootstrap invites the first admins (no admin asked), staff. Provisional (GAP-MOD11-05)')
ON CONFLICT (key, locale) DO NOTHING;
