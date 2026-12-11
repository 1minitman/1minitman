-- MOD-03-API-followup-email-copy-args (P-0309; TRX-176, GAP-MOD03-89, GAP-MOD03-90). Phase:
-- expand; data only.
--
-- N18, the new-device sign-in notice, says "{device} in {city}. Was this you?" (board NT4). The
-- sign-in store passes the device's model as `device` and its city as `city`; when either is not
-- known it passes this copy instead, read from i18n_strings in the member's locale, else en:
-- `device` by platform (iOS, Android, any other), `city` one phrase. Without them the notice failed
-- to render and no member received it. The same text is in packages/i18n en.json
-- (`ARGUMENT_COPY`). Provisional: no board shows these cases, so the copy goes to the owner's copy
-- review (GAP-MOD03-90, with GAP-MOD11-05). ON CONFLICT DO NOTHING keeps any value an editor or an
-- earlier import has set.

INSERT INTO i18n_strings (key, locale, value, status, is_icu, description) VALUES
  ('n18.device.unknown.ios', 'en', 'An iPhone', 'published', false, 'N18 {device} when an iOS device sent no model. Provisional (GAP-MOD03-90, GAP-MOD11-05)'),
  ('n18.device.unknown.android', 'en', 'An Android phone', 'published', false, 'N18 {device} when an Android device sent no model. Provisional (GAP-MOD03-90, GAP-MOD11-05)'),
  ('n18.device.unknown.other', 'en', 'A new device', 'published', false, 'N18 {device} when a web or other device sent no model. Provisional (GAP-MOD03-90, GAP-MOD11-05)'),
  ('n18.city.unknown', 'en', 'an unknown place', 'published', false, 'N18 {city} when the device''s city is not known; reads "… in an unknown place". Provisional (GAP-MOD03-90, GAP-MOD11-05)')
ON CONFLICT (key, locale) DO NOTHING;
