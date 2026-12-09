-- MOD-02-DB-02 (TRX-127; GAP-MOD02-03, GAP-MOD02-04). Translation publishes and the English names
-- of the seeded languages and countries.
--
-- 1. i18n_publishes records each publish of a locale (TRX-082, decided 26 Nov 2026): a version per
--    locale, the snapshot file in R2 that clients (GET /v1/i18n/{locale}, TRX-036) and the export
--    read, its hash and who published it. Editing an i18n_strings row no longer changes what
--    members see until the next publish. The bucket is settled by MOD-02-API-08 ([TR §4.3]).
-- 2. worker_jobs gains i18n.publish, which writes that snapshot when a locale is published (A25).
--    It is not destructive and does not run on demand: the publish action starts it. The job name
--    check allowed no digits, so it refused the name TRX-082 decided; it now allows digits. Every
--    existing name still passes (expand only).
-- 3. English rows for the keys the seeded languages and countries name (TRX-036): lang.* and
--    country.*, 53 rows. The value is the English name of the code in CLDR (Unicode's locale
--    data), or the row's native_name where CLDR has none (ijo, urh, nup, asl). Published, as
--    the copy is factual; an editor changes it in A25. No pcm or fr rows: clients fall back to
--    en until a translation exists. Authored copy for the other seeded keys comes through
--    packages/i18n (a later task). ON CONFLICT DO NOTHING keeps any value an editor has set.

CREATE TABLE IF NOT EXISTS i18n_publishes (
  id             uuid PRIMARY KEY DEFAULT uuid_v7(),
  locale         app_locale NOT NULL,
  version        integer NOT NULL CHECK (version > 0),
  strings_count  integer NOT NULL CHECK (strings_count >= 0),
  storage_key    text NOT NULL,
  sha256         sha256_hash NOT NULL,
  published_by   uuid REFERENCES admin_users(id) ON DELETE SET NULL,
  published_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (locale, version)
);
COMMENT ON TABLE i18n_publishes IS 'One row per publish of a locale (A25): version, the snapshot file in R2 that clients and the export read, its SHA-256 and the publisher. The newest version of a locale is live. Migration 0016, TRX-082, TRX-127. PII: none.';

ALTER TABLE worker_jobs DROP CONSTRAINT IF EXISTS worker_jobs_name_check;
ALTER TABLE worker_jobs ADD CONSTRAINT worker_jobs_name_check CHECK (name ~ '^[a-z0-9_]+(\.[a-z0-9_]+)+$');

INSERT INTO worker_jobs (name, schedule, description, module, run_now_allowed, is_destructive, source_ref) VALUES
 ('i18n.publish','on publish','Write the published strings of a locale to a versioned snapshot file in R2 and record it in i18n_publishes','A25',false,false,'TRX-082')
ON CONFLICT (name) DO NOTHING;

INSERT INTO i18n_strings (key, locale, value, status, is_icu) VALUES
 ('lang.en', 'en', 'English', 'published', false),
 ('lang.pcm', 'en', 'Nigerian Pidgin', 'published', false),
 ('lang.fr', 'en', 'French', 'published', false),
 ('lang.yo', 'en', 'Yoruba', 'published', false),
 ('lang.ig', 'en', 'Igbo', 'published', false),
 ('lang.ha', 'en', 'Hausa', 'published', false),
 ('lang.bin', 'en', 'Bini', 'published', false),
 ('lang.efi', 'en', 'Efik', 'published', false),
 ('lang.ibb', 'en', 'Ibibio', 'published', false),
 ('lang.tiv', 'en', 'Tiv', 'published', false),
 ('lang.ijo', 'en', 'Ijaw', 'published', false),
 ('lang.urh', 'en', 'Urhobo', 'published', false),
 ('lang.tw', 'en', 'Twi', 'published', false),
 ('lang.sw', 'en', 'Swahili', 'published', false),
 ('lang.ar', 'en', 'Arabic', 'published', false),
 ('lang.ee', 'en', 'Ewe', 'published', false),
 ('lang.ff', 'en', 'Fula', 'published', false),
 ('lang.kr', 'en', 'Kanuri', 'published', false),
 ('lang.nup', 'en', 'Nupe', 'published', false),
 ('lang.zu', 'en', 'Zulu', 'published', false),
 ('lang.am', 'en', 'Amharic', 'published', false),
 ('lang.wo', 'en', 'Wolof', 'published', false),
 ('lang.pt', 'en', 'Portuguese', 'published', false),
 ('lang.es', 'en', 'Spanish', 'published', false),
 ('lang.de', 'en', 'German', 'published', false),
 ('lang.it', 'en', 'Italian', 'published', false),
 ('lang.zh', 'en', 'Chinese', 'published', false),
 ('lang.hi', 'en', 'Hindi', 'published', false),
 ('lang.nl', 'en', 'Dutch', 'published', false),
 ('lang.ru', 'en', 'Russian', 'published', false),
 ('lang.tr', 'en', 'Turkish', 'published', false),
 ('lang.ja', 'en', 'Japanese', 'published', false),
 ('lang.ko', 'en', 'Korean', 'published', false),
 ('lang.asl', 'en', 'Sign language', 'published', false),
 ('country.ng', 'en', 'Nigeria', 'published', false),
 ('country.gh', 'en', 'Ghana', 'published', false),
 ('country.ke', 'en', 'Kenya', 'published', false),
 ('country.ci', 'en', 'Côte d’Ivoire', 'published', false),
 ('country.gb', 'en', 'United Kingdom', 'published', false),
 ('country.us', 'en', 'United States', 'published', false),
 ('country.za', 'en', 'South Africa', 'published', false),
 ('country.fr', 'en', 'France', 'published', false),
 ('country.ca', 'en', 'Canada', 'published', false),
 ('country.ae', 'en', 'United Arab Emirates', 'published', false),
 ('country.de', 'en', 'Germany', 'published', false),
 ('country.ie', 'en', 'Ireland', 'published', false),
 ('country.it', 'en', 'Italy', 'published', false),
 ('country.nl', 'en', 'Netherlands', 'published', false),
 ('country.be', 'en', 'Belgium', 'published', false),
 ('country.es', 'en', 'Spain', 'published', false),
 ('country.pt', 'en', 'Portugal', 'published', false),
 ('country.se', 'en', 'Sweden', 'published', false),
 ('country.cm', 'en', 'Cameroon', 'published', false)
ON CONFLICT (key, locale) DO NOTHING;
