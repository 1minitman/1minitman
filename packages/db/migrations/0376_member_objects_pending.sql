-- 0376 · P-1406 (TRX-1181; coordinator, 1 Jan 2027): the count of a member's storage objects still
-- waiting to be deleted, for the admin screens that report an erasure.
-- Phase: expand; one function added.
--
-- An erasure deletes the member's media rows in a transaction and their objects in R2 after it
-- commits (P-1393); a delete that fails stays listed in media_object_deletions (0373) until the
-- retry clears it. Until then the erasure is "rows erased, object deletes pending", never
-- "deleted". A36 Deletions and the Member 360 data-requests deletions rows show that count.
--
-- member_objects_pending(uuid): the listed rows whose key is the member's. Every member media key
-- starts `u/<user>/` or `e/<user>/` (the member API's insert policy on media_assets, 0311; the
-- worker's rendition keys); packages/db/src/member-object-keys.ts holds the same two prefixes and
-- member-object-keys.test.ts pins every writer to them. It returns an integer and nothing else:
-- never a key. A security definer with a pinned search_path; the admin API alone may execute it.
-- Member 360 reads it in place of the table (MOD-05 plan §3.2, A10 Data requests, v1.13): the part
-- still reads no table outside its row, and no storage key reaches it.
--
--   * Down: DROP FUNCTION member_objects_pending(uuid).

CREATE OR REPLACE FUNCTION member_objects_pending(p_user uuid) RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT count(*)::int FROM media_object_deletions d
   WHERE starts_with(d.storage_key, 'u/' || p_user::text || '/')
      OR starts_with(d.storage_key, 'e/' || p_user::text || '/')
$$;
REVOKE ALL ON FUNCTION member_objects_pending(uuid) FROM PUBLIC;
COMMENT ON FUNCTION member_objects_pending(uuid) IS
  'P-1406 (TRX-1181): the count of the member''s storage objects still listed in media_object_deletions (keys u/<user>/ and e/<user>/): an erasure is complete only at 0. An integer, never a key. Admin API only.';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_admin_api') THEN
    GRANT EXECUTE ON FUNCTION member_objects_pending(uuid) TO app_admin_api;
  END IF;
END $$;
