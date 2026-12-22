-- 0239 · MOD-11 follow-up: the four push-only templates write the inbox too (P-0831; TRX-605), as
-- ruled by api-coordinator on 22 Dec 2026 from the MOD-11 gate survey (P-0774). Phase: expand; data
-- only, nothing is altered or dropped.
--
-- MOD-11 rule 3: "an inbox row is written for every push" [SQL `inbox_items` comment]. The deliverer
-- writes `inbox_items` from a template's `in_app` row, and the baseline seeded four templates with
-- `{push}` alone, so they pushed and left no trace in D16:
--   * N10 (daily specs reset), N34 (new people near you): daily, `daily` category;
--   * N25 (safety check-in due): `security`, bypasses quiet hours;
--   * N33 (incoming or missed call): `msgs`.
-- Each gains `in_app` in `channels`. The rule is the source and the seed was wrong, so there is no
-- exemption (coordinator). `required_channels`, the throttle and the copy are unchanged: the inbox
-- renders the template's own title and body keys, which 0034 published in `en` for all four.
--
-- Only a template still pushing without `in_app` is changed, by appending it, so any channel an admin
-- set in A25 since is kept, and the statement is safe to run a second time.

UPDATE notification_templates
   SET channels = array_append(channels, 'in_app'::notif_channel_t)
 WHERE code IN ('N10', 'N25', 'N33', 'N34')
   AND 'push' = ANY (channels)
   AND NOT ('in_app' = ANY (channels));
