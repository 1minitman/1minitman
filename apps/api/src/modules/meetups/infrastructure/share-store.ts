import type { Database, Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import type { ShareStore, ShareViewRow } from '../application/share-page';

// LG5 on PostgreSQL (MOD-13-API-06, P-0577): the member API's login with no member set, as 0142's
// token definers are written for (the page has no login); nothing else is read.

const rows = async <T>(tx: Tx, query: SQL) => (await tx.execute(query)) as unknown as T[];

const iso = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** A transaction on the member API's pool with the member context cleared. */
const anonymous = <T>(database: Database, run: (tx: Tx) => Promise<T>) =>
  database.db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.user_id', '', true)`);
    return run(tx);
  });

/** The hash as a hex text decoded in the query (a 32-byte `sha256_hash`). */
const hashOf = (hash: Buffer) => sql`decode(${hash.toString('hex')}, 'hex')::sha256_hash`;

export const postgresShareStore = (database: Database): ShareStore => ({
  view: (hash) =>
    anonymous(database, async (tx) => {
      const [r] = await rows<{
        meetup_title: string;
        starts_at: string;
        ends_at: string;
        venue_name: string;
        venue_area: string | null;
        venue_latitude: number;
        venue_longitude: number;
        match_nickname: string | null;
        match_verified: boolean | null;
        alerted: boolean;
        member_phone: string | null;
        coarse_latitude: number | null;
        coarse_longitude: number | null;
        emergency_country: string | null;
        emergency_number: string | null;
        emergency_number_verified: boolean;
      }>(
        tx,
        sql`SELECT v.meetup_title, ${iso(sql`v.starts_at`)} AS starts_at, ${iso(sql`v.ends_at`)} AS ends_at,
                   v.venue_name, v.venue_area, v.venue_latitude, v.venue_longitude,
                   v.match_nickname, v.match_verified, v.alerted, v.member_phone,
                   v.coarse_latitude, v.coarse_longitude, v.emergency_country, v.emergency_number,
                   v.emergency_number_verified
              FROM meetup_share_view(${hashOf(hash)}) v`,
      );
      if (!r) return null;
      const row: ShareViewRow = {
        meetupTitle: r.meetup_title,
        startsAt: r.starts_at,
        endsAt: r.ends_at,
        venueName: r.venue_name,
        venueArea: r.venue_area,
        venueLatitude: Number(r.venue_latitude),
        venueLongitude: Number(r.venue_longitude),
        matchNickname: r.match_nickname,
        matchVerified: r.match_verified,
        alerted: Boolean(r.alerted),
        memberPhone: r.member_phone,
        coarseLatitude: r.coarse_latitude === null ? null : Number(r.coarse_latitude),
        coarseLongitude: r.coarse_longitude === null ? null : Number(r.coarse_longitude),
        emergencyCountry: r.emergency_country,
        emergencyNumber: r.emergency_number,
        emergencyNumberVerified: r.emergency_number_verified === true,
      };
      return row;
    }),
  viewed: (hash) =>
    anonymous(database, async (tx) => {
      const [r] = await rows<{ ok: boolean }>(
        tx,
        sql`SELECT meetup_share_viewed(${hashOf(hash)}) AS ok`,
      );
      return Boolean(r?.ok);
    }),
});
