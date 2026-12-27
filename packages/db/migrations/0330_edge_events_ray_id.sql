-- 0330 · P-1121 (TRX-895; MOD-17-WRK-01, `edge.import`): Cloudflare's security events, imported
-- every 15 minutes over a window that overlaps the last one, are stored once each, and only as
-- an address prefix.
--   * `ray_id`: Cloudflare's id of the request the event is about. With `occurred_at` (the
--     partition key, which every unique index on a partitioned table must include) it is unique,
--     so an import that reads an event again adds nothing (`ON CONFLICT DO NOTHING`).
--   * The /24 (IPv4) or /48 (IPv6) CHECK that every other `ip_prefix` column carries
--     (1MM-DB-06 truncated IP addresses; the table's own comment: "IP stored as a prefix only").
-- The table has had no writer (the job was parked), so both apply to an empty table. Re-runnable.

ALTER TABLE edge_security_events ADD COLUMN IF NOT EXISTS ray_id text;

CREATE UNIQUE INDEX IF NOT EXISTS uq_edge_events_ray ON edge_security_events (occurred_at, ray_id);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'edge_security_events'::regclass
      AND conname = 'edge_security_events_ip_prefix_truncated'
  ) THEN
    ALTER TABLE edge_security_events
      ADD CONSTRAINT edge_security_events_ip_prefix_truncated CHECK (
        ip_prefix IS NULL
        OR (family(ip_prefix) = 4 AND masklen(ip_prefix) = 24)
        OR (family(ip_prefix) = 6 AND masklen(ip_prefix) = 48)
      );
  END IF;
END
$$;

COMMENT ON COLUMN edge_security_events.ray_id IS
  'P-1121: Cloudflare''s ray id of the request; unique with occurred_at, so a re-import adds nothing.';
