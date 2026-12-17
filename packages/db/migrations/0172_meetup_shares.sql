-- 0172 · MOD-13-API-06 (P-0577; TRX-362; MOD-13 plan §4.1, §4.3 rules 16–19; api-coordinator
-- 15 Dec 2026). Phase: expand.
-- Rule 16: when a date is accepted and its creator chose to share (`share_with_trusted`), each of
-- the creator's active trusted contacts gets one `meetup_shares` row and one `date_shared` message
-- queued for the sender job (MOD-13-WRK-03). Shares are automatic: there is no member route to
-- create, revoke or list them (coordinator, 15 Dec 2026); contact removal (0165), opt-out (rule 15)
-- and cancel end them.
--
-- The token (coordinator, 15 Dec 2026): only a SHA-256 hash is ever stored, and the token itself
-- appears only in a message, so it is minted when a message is sent: the sender job generates a
-- random 32-byte token, writes its hash to the contact's one share row in the transaction that
-- claims the message, puts the token in the text and forgets it. Until then the row holds the hash
-- of a random value that is never sent, so no link works before its message goes out. A later
-- message to the same contact for the same meet-up (the missed check-in alert) replaces the hash:
-- the newest message's link is the live one, and an older link answers as a revoked one does
-- (rule 19's single 404).
--
-- `expires_at` is the meet-up's end plus `share_link.expiry_hours_after` (rule 17); a new time
-- moves it. The public read is `meetup_share_view()` and `meetup_share_viewed()` (0142).
--
-- Run notes
--   * Every statement is safe to run a second time.

CREATE OR REPLACE FUNCTION meetup_shares_sync() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_expires timestamptz;
BEGIN
  IF NEW.kind <> 'date' OR NEW.status <> 'accepted' OR NOT NEW.share_with_trusted THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'accepted' AND OLD.ends_at = NEW.ends_at THEN
    RETURN NEW;
  END IF;
  v_expires := NEW.ends_at + make_interval(hours => config_int('share_link.expiry_hours_after', 24));
  -- A new time moves the live links' expiry (rule 17).
  UPDATE meetup_shares SET expires_at = v_expires
   WHERE meetup_id = NEW.id AND revoked_at IS NULL;
  -- Each active contact without a share yet: the row, and one date_shared message (rule 16).
  WITH added AS (
    INSERT INTO meetup_shares (meetup_id, user_id, trusted_contact_id, token_hash, expires_at)
    SELECT NEW.id, NEW.created_by, t.id, sha256(uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid())),
           v_expires
      FROM trusted_contacts t
     WHERE t.user_id = NEW.created_by AND t.status = 'active' AND t.removed_at IS NULL
    ON CONFLICT (meetup_id, trusted_contact_id) DO NOTHING
    RETURNING trusted_contact_id
  )
  INSERT INTO trusted_contact_messages (trusted_contact_id, meetup_id, direction, kind, channel)
  SELECT a.trusted_contact_id, NEW.id, 'outbound', 'date_shared', t.channel::text::notif_channel_t
    FROM added a JOIN trusted_contacts t ON t.id = a.trusted_contact_id;
  RETURN NEW;
END $$;
COMMENT ON FUNCTION meetup_shares_sync() IS
  'Rule 16 (P-0577, TRX-362): an accepted date whose creator chose to share gives each of the creator''s active contacts one meetup_shares row (expiring share_link.expiry_hours_after past the end; a new time moves it) and one date_shared message for the sender job, which mints the token. Migration 0172.';
REVOKE ALL ON FUNCTION meetup_shares_sync() FROM PUBLIC;
DROP TRIGGER IF EXISTS trg_meetups_shares ON meetups;
CREATE TRIGGER trg_meetups_shares AFTER INSERT OR UPDATE OF status, ends_at ON meetups
  FOR EACH ROW EXECUTE FUNCTION meetup_shares_sync();
