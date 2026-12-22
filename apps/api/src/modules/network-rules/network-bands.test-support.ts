import { withAdminTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';

// The IP-rule test files write their networks as 198.19.x.0/24 (the 198.18.0.0/15 benchmark range).
// A live rule, or a pending create request, with the same network, list and scope is a 409
// duplicate, and a file's cleanup removes its rules but not its approval requests. Two files that
// drew the same third octet at random therefore failed by order (CI on #800, P-0838). Each file now
// draws from its own band, and skips any octet a rule or a pending request already holds.

/** The third octets of 198.19.x.0/24 networks held by a rule or a pending create request. */
const heldThirds = async (database: Database): Promise<Set<number>> => {
  const rows = (await withAdminTx(database, (tx) =>
    tx.execute(sql`
      SELECT split_part(host(cidr), '.', 3)::int AS third FROM ip_access_rules
       WHERE host(cidr) LIKE '198.19.%' AND removed_at IS NULL
      UNION
      SELECT split_part(payload -> 'after' ->> 'cidr', '.', 3)::int FROM admin_approvals
       WHERE status = 'pending' AND payload -> 'after' ->> 'cidr' LIKE '198.19.%'`),
  )) as unknown as { third: number }[];
  return new Set([...rows].map((row) => Number(row.third)));
};

/**
 * A per-run third octet for a file's 198.19.x.0/24 networks, drawn from the file's own band
 * [`from`, `to`) with none of the `width` octets from it held already.
 */
export const freeOctet = async (
  database: Database,
  from: number,
  to: number,
  width: number,
): Promise<number> => {
  const held = await heldThirds(database);
  const free = Array.from({ length: to - from }, (_, i) => from + i).filter((start) =>
    Array.from({ length: width }, (_, i) => start + i).every((third) => !held.has(third)),
  );
  if (free.length === 0) throw new Error(`no free 198.19 band in [${from}, ${to})`);
  return free[Math.floor(Math.random() * free.length)]!;
};
