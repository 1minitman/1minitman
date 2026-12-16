-- 0144 · MOD-12-API-03 (P-0545; TRX-330; MOD-12 plan §4.1 `POST /v1/groups`, §4.3 rules 2–7;
-- GAP-MOD12-25, GAP-MOD12-26; api-coordinator 15 Dec 2026). Phase: expand.
--
-- create_group(member, name, description, topic, icon_key, join_rule, post_rule, rules): the one
-- write path of a new group (0135 gives the member no insert on any group table). In one
-- transaction, under a transaction advisory lock on ('groups.own', member), so two creates at
-- the limit make one group:
--   1. Rule 2: the member's owned groups (owner_id, not deleted) must be fewer than their
--      `groups.own_max`, read here from `role_entitlements` for the member's current role (the
--      matrix the API's resolver reads; a JSON null is unlimited). Never taken from the caller.
--      At the limit: 53400 'own limit' (the API answers 403 `entitlement` or 409
--      `own_limit_reached`).
--   2. Rules 5–6: the group, `pending_review`, `guidelines_accepted_at` now (the request's
--      confirmation is checked by the contract), `member_count` 1, and a slug: the name in
--      [a-z0-9-] with a short suffix of the group id, unique under `uq_groups_slug`.
--   3. Rule 7: the owner's membership (owner, active, joined now).
--   4. Rule 4: the owner rules at positions 1..n (at most 5, 3–80 characters: the CHECKs).
--   5. Rule 6: a `group_review` moderation case for the group (subject the owner, their
--      country), due after `media.review_sla_hours` (group review is content review, as media;
--      GAP-MOD12-25: a dedicated key may be wanted, the owner's decision), 24 when unset.
-- The name's contact CHECK (`ck_groups_name_contact`, rule 3) stays the backstop: the API runs the
-- abuse rules first and answers a CHECK violation with 422, never a 500.
--
-- Refusals (nothing is written):
--   42501 'actor mismatch' / 'member context required'   the 0007 actor guard
--   53400 'own limit'                                     rule 2
--   22023 'too many rules'                                more than five
--
-- Guard (0007): with a member context the member must be the caller; EXECUTE to app_api only
-- (roles.sql).
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: EXECUTE is granted there.
--   * Functions only. Safe to run a second time.
--   * Down: DROP FUNCTION create_group(uuid, text, text, text, text, group_join_rule_t,
--     group_post_rule_t, text[]).

CREATE OR REPLACE FUNCTION create_group(p_member uuid, p_name text, p_description text,
                                        p_topic text, p_icon_key text,
                                        p_join_rule group_join_rule_t,
                                        p_post_rule group_post_rule_t, p_rules text[])
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_limit jsonb;
  v_owned int;
  v_id uuid := uuid_v7();
  v_slug text;
  v_hours int;
BEGIN
  -- 0007 actor guard.
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  IF coalesce(array_length(p_rules, 1), 0) > 5 THEN
    RAISE EXCEPTION 'too many rules' USING ERRCODE = '22023';
  END IF;

  -- 1. Rule 2, under the member's lock.
  PERFORM pg_advisory_xact_lock(hashtextextended('groups.own:' || p_member::text, 0));
  SELECT re.value INTO v_limit
    FROM users u JOIN role_entitlements re ON re.role = u.role AND re.entitlement_key = 'groups.own_max'
   WHERE u.id = p_member;
  SELECT count(*)::int INTO v_owned FROM groups g WHERE g.owner_id = p_member AND g.deleted_at IS NULL;
  IF v_limit IS NULL                                               -- no row: no right to own
     OR (jsonb_typeof(v_limit) = 'number' AND v_owned >= (v_limit #>> '{}')::numeric) THEN
    RAISE EXCEPTION 'own limit' USING ERRCODE = '53400';
  END IF;

  -- 2. The group, in review, with its slug.
  v_slug := trim(BOTH '-' FROM left(regexp_replace(lower(p_name), '[^a-z0-9]+', '-', 'g'), 50));
  v_slug := CASE WHEN length(v_slug) >= 2 THEN v_slug || '-' ELSE 'group-' END
            || right(replace(v_id::text, '-', ''), 8);
  INSERT INTO groups (id, owner_id, name, description, topic, icon_key, join_rule, post_rule,
                      status, member_count, guidelines_accepted_at, slug)
  VALUES (v_id, p_member, p_name, p_description, coalesce(p_topic, 'other'), p_icon_key,
          p_join_rule, p_post_rule, 'pending_review', 1, now(), v_slug);

  -- 3. The owner.
  INSERT INTO group_members (group_id, user_id, role, status, joined_at)
  VALUES (v_id, p_member, 'owner', 'active', now());

  -- 4. The owner rules, in the order given.
  INSERT INTO group_rules (group_id, position, text)
  SELECT v_id, r.position, r.text
    FROM unnest(coalesce(p_rules, '{}')) WITH ORDINALITY AS r(text, position);

  -- 5. The review case.
  SELECT CASE WHEN jsonb_typeof(value) = 'number' AND (value #>> '{}')::numeric >= 1
              THEN (value #>> '{}')::numeric::int END
    INTO v_hours FROM remote_config WHERE key = 'media.review_sla_hours';
  INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, country, priority,
                                status, sla_due_at)
  VALUES ('group_review', p_member, 'groups', v_id, (SELECT u.country FROM users u WHERE u.id = p_member),
          3, 'queued', now() + make_interval(hours => coalesce(v_hours, 24)))
  ON CONFLICT (kind, source_table, source_id) DO NOTHING;

  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION create_group(uuid, text, text, text, text, group_join_rule_t,
                                    group_post_rule_t, text[]) FROM PUBLIC;
COMMENT ON FUNCTION create_group(uuid, text, text, text, text, group_join_rule_t, group_post_rule_t, text[]) IS 'Creates a group for the calling member (P-0545, TRX-330; rules 2–7): within groups.own_max of their role (read here), in review, with its owner, rules and a group_review case. 53400 at the limit.';
