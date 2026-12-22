-- 0248 · MOD-15-API-10 (P-0852; TRX-626; TRX-639; GAP-MOD15-13), as ruled by api-coordinator on
-- 22 Dec 2026. Phase: expand; one function, no table change.
--
-- The `/get` and QR redirect counts reach `web_redirects_daily` from the edge (the website's Pages
-- Function, MOD-15-WEB-02) through `POST /public/v1/redirect-events`, signed with the edge secret
-- (TRX-639: HMAC-SHA256 over `timestamp + "." + raw body`, a 300-second window; the API checks it
-- before it reads the body). The member API login has no right on the table (roles.sql), so the
-- counts go through this definer.
--
-- record_redirect_counts(rows): adds each row's hits to its day's counter and answers the number
-- of rows written. It refuses the whole batch ('invalid', 22023) unless:
--   * it is a JSON array of 1 to 500 rows;
--   * each row has exactly the keys day, event, store, src, placement, campaign, country, hits:
--     never an address, an agent or anything else (rule 21: `/get` stores no IP);
--   * day is a UTC date from two days ago to today (an edge batch flushed late still lands; nothing
--     older or in the future does);
--   * event and store are values of the table's CHECKs;
--   * src, placement and campaign are at most 40 characters of a-z, 0-9, '_', '.' and '-' (empty
--     allowed): the edge lower-cases them, and anything else is not a campaign tag;
--   * country is '' or two capital letters;
--   * hits is a whole number from 1 to 1,000,000.
-- A row of a day already counted adds to it, so a batch posted twice is counted twice: the
-- signature's timestamp window bounds a replay (TRX-639).
-- SECURITY DEFINER, search_path pinned, EXECUTE revoked from PUBLIC and granted to the member API
-- only, guarded as CI migrates before the roles exist.
--
-- Safe to run a second time.

CREATE OR REPLACE FUNCTION record_redirect_counts(p_rows jsonb) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_row jsonb;
  v_today date := (now() AT TIME ZONE 'UTC')::date;
  v_day date;
  v_hits numeric;
  v_count integer := 0;
BEGIN
  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array'
     OR jsonb_array_length(p_rows) < 1 OR jsonb_array_length(p_rows) > 500 THEN
    RAISE EXCEPTION 'invalid' USING ERRCODE = '22023';
  END IF;
  FOR v_row IN SELECT value FROM jsonb_array_elements(p_rows) LOOP
    IF jsonb_typeof(v_row) <> 'object'
       OR (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(v_row) k)
          IS DISTINCT FROM ARRAY['campaign', 'country', 'day', 'event', 'hits', 'placement', 'src',
                                 'store']::text[] THEN
      RAISE EXCEPTION 'invalid' USING ERRCODE = '22023';
    END IF;
    IF jsonb_typeof(v_row -> 'day') <> 'string' OR jsonb_typeof(v_row -> 'event') <> 'string'
       OR jsonb_typeof(v_row -> 'store') <> 'string' OR jsonb_typeof(v_row -> 'src') <> 'string'
       OR jsonb_typeof(v_row -> 'placement') <> 'string'
       OR jsonb_typeof(v_row -> 'campaign') <> 'string'
       OR jsonb_typeof(v_row -> 'country') <> 'string'
       OR jsonb_typeof(v_row -> 'hits') <> 'number' THEN
      RAISE EXCEPTION 'invalid' USING ERRCODE = '22023';
    END IF;
    IF (v_row ->> 'day') !~ '^\d{4}-\d{2}-\d{2}$' THEN
      RAISE EXCEPTION 'invalid' USING ERRCODE = '22023';
    END IF;
    BEGIN
      v_day := (v_row ->> 'day')::date;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'invalid' USING ERRCODE = '22023';
    END;
    v_hits := (v_row ->> 'hits')::numeric;
    IF v_day < v_today - 2 OR v_day > v_today
       OR (v_row ->> 'event') NOT IN ('store_redirect', 'qr_scan')
       OR (v_row ->> 'store') NOT IN ('app_store', 'google_play', 'download', 'waitlist')
       OR (v_row ->> 'src') !~ '^[a-z0-9_.-]{0,40}$'
       OR (v_row ->> 'placement') !~ '^[a-z0-9_.-]{0,40}$'
       OR (v_row ->> 'campaign') !~ '^[a-z0-9_.-]{0,40}$'
       OR (v_row ->> 'country') !~ '^([A-Z]{2})?$'
       OR v_hits <> trunc(v_hits) OR v_hits < 1 OR v_hits > 1000000 THEN
      RAISE EXCEPTION 'invalid' USING ERRCODE = '22023';
    END IF;
    INSERT INTO public.web_redirects_daily (day, event, store, src, placement, campaign, country, hits)
    VALUES (v_day, v_row ->> 'event', v_row ->> 'store', v_row ->> 'src', v_row ->> 'placement',
            v_row ->> 'campaign', v_row ->> 'country', v_hits::integer)
    ON CONFLICT (day, event, store, src, placement, campaign, country)
      DO UPDATE SET hits = public.web_redirects_daily.hits + EXCLUDED.hits;
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END;
$$;
REVOKE ALL ON FUNCTION record_redirect_counts(jsonb) FROM PUBLIC;
COMMENT ON FUNCTION record_redirect_counts(jsonb) IS
  'P-0852 (TRX-626, TRX-639, GAP-MOD15-13): the edge''s /get and QR counts, added to web_redirects_daily per day and dimension. Exactly the eight keys per row (never an IP), 1 to 500 rows, UTC days from two days ago to today, the table''s event and store values, tags of at most 40 a-z 0-9 _ . -, a two-letter country or none, 1 to 1,000,000 hits; otherwise the batch is refused (22023). Member API only.';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    GRANT EXECUTE ON FUNCTION record_redirect_counts(jsonb) TO app_api;
  END IF;
END $$;
