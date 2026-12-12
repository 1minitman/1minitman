import { spotlightConfig, withMemberTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { withAuditedAdminTx, type AuditContext } from '../../admin-access';
import type {
  AdminSpotlightTurn,
  SpotlightAdminStore,
  SpotlightScopeTarget,
  TurnChangeResult,
} from '../application/admin';
import type { SpotlightMemberStore, SpotlightTurnView } from '../application/spotlight';
import { ADMIN_TURN_CHANGES, turnAuditAction, type AdminTurnChange } from '../domain/spotlight';

// PostgreSQL side of Spotlight (MOD-07-API-08). The member's reads run in the member's own
// transaction; the admin's change is one audited transaction whose UPDATE carries the source
// status, so a turn the worker started a moment before is refused (409), never overwritten.

type Row = Record<string, unknown>;
const iso = (value: unknown): string => new Date(value as string | Date).toISOString();

const turnView = (row: Row): SpotlightTurnView => ({
  id: String(row.id),
  status: String(row.status),
  starts_at: iso(row.starts_at),
  ends_at: iso(row.ends_at),
  impressions: Number(row.impressions),
  likes_received: Number(row.likes_received),
  somewhats_received: Number(row.somewhats_received),
});

const ADMIN_COLUMNS = sql`r.id::text AS id, r.user_id::text AS user_id, r.city_id,
  to_char(r.week_start, 'YYYY-MM-DD') AS week_start, r.turn_no, r.position, r.is_priority,
  r.starts_at, r.ends_at, r.status, r.impressions, r.likes_received`;

const adminTurn = (row: Row): AdminSpotlightTurn => ({
  id: String(row.id),
  user_id: String(row.user_id),
  city_id: row.city_id === null ? null : Number(row.city_id),
  week_start: String(row.week_start),
  turn_no: Number(row.turn_no),
  position: row.position === null ? null : Number(row.position),
  is_priority: row.is_priority === true,
  starts_at: iso(row.starts_at),
  ends_at: iso(row.ends_at),
  status: String(row.status),
  impressions: Number(row.impressions),
  likes_received: Number(row.likes_received),
});

const target = (row: Row | undefined): SpotlightScopeTarget | null =>
  row
    ? {
        country: row.country === null ? null : String(row.country),
        city: row.city_id === null ? null : String(row.city_id),
      }
    : null;

export const postgresSpotlightMember = (database: Database): SpotlightMemberStore => {
  const read = <T>(memberId: string, run: Parameters<typeof withMemberTx<T>>[2]) =>
    withMemberTx(database, memberId, run);
  return {
    off: (memberId) => read(memberId, async (tx) => (await spotlightConfig(tx)).off),
    async member(memberId) {
      const [row] = await read(memberId, (tx) =>
        tx.execute<Row>(sql`
          SELECT u.is_verified, COALESCE(p.spotlight_opt_out, false) AS opt_out,
                 COALESCE((SELECT (re.value #>> '{}')::int FROM role_entitlements re
                            WHERE re.role = u.role AND re.entitlement_key = 'spotlight.turns_per_week'),
                          0) AS turns
            FROM users u LEFT JOIN profiles p ON p.user_id = u.id
           WHERE u.id = ${memberId}::uuid`),
      );
      return row
        ? {
            turnsPerWeek: Number(row.turns),
            isVerified: row.is_verified === true,
            optOut: row.opt_out === true,
          }
        : null;
    },
    async turn(memberId) {
      const [row] = await read(memberId, (tx) =>
        tx.execute<Row>(sql`
          SELECT id::text AS id, status, starts_at, ends_at, impressions, likes_received,
                 somewhats_received
            FROM spotlight_rotations
           WHERE user_id = ${memberId}::uuid
             AND (status = 'live' OR (status = 'scheduled' AND starts_at > now()))
           ORDER BY status = 'live' DESC, starts_at
           LIMIT 1`),
      );
      return row ? turnView(row) : null;
    },
    async setOptOut(memberId, optOut) {
      await read(memberId, (tx) =>
        tx.execute(
          sql`UPDATE profiles SET spotlight_opt_out = ${optOut} WHERE user_id = ${memberId}::uuid`,
        ),
      );
    },
  };
};

/** Thrown inside the audited transaction to roll it back with a refusal, before any audit row. */
class Refused extends Error {
  constructor(readonly code: 'not_found' | 'illegal_state') {
    super(code);
  }
}

export const postgresSpotlightAdmin = (database: Database): SpotlightAdminStore => ({
  async city(cityId) {
    const [row] = await database.db.execute<Row>(
      sql`SELECT id AS city_id, country FROM cities WHERE id = ${cityId}`,
    );
    return target(row);
  },
  async list(weekStart, cityId) {
    const rows = await database.db.execute<Row>(sql`
      SELECT ${ADMIN_COLUMNS} FROM spotlight_rotations r
       WHERE r.week_start = ${weekStart}::date AND r.city_id = ${cityId}
       ORDER BY r.turn_no, r.position NULLS LAST, r.starts_at, r.id`);
    return rows.map(adminTurn);
  },
  async turn(id) {
    // A turn with no city is matched by its member's country (only a global scope otherwise).
    const [row] = await database.db.execute<Row>(sql`
      SELECT r.city_id, COALESCE(c.country, u.country) AS country
        FROM spotlight_rotations r
        JOIN users u ON u.id = r.user_id
        LEFT JOIN cities c ON c.id = r.city_id
       WHERE r.id = ${id}::uuid`);
    return target(row);
  },
  async change(
    context: AuditContext,
    id: string,
    change: AdminTurnChange,
  ): Promise<TurnChangeResult> {
    try {
      const turn = await withAuditedAdminTx(database, context, async (tx, audit) => {
        const [row] = await tx.execute<Row>(sql`
          UPDATE spotlight_rotations r SET status = ${ADMIN_TURN_CHANGES[change]}
           WHERE r.id = ${id}::uuid AND r.status = 'scheduled'
          RETURNING ${ADMIN_COLUMNS}`);
        if (!row) {
          const [exists] = await tx.execute(
            sql`SELECT 1 FROM spotlight_rotations WHERE id = ${id}::uuid`,
          );
          throw new Refused(exists ? 'illegal_state' : 'not_found');
        }
        await audit({
          action: turnAuditAction(change),
          targetType: 'spotlight_rotation',
          targetId: id,
          before: { status: 'scheduled' },
          after: { status: ADMIN_TURN_CHANGES[change] },
          plain: ['status'],
        });
        return adminTurn(row);
      });
      return { ok: true, turn };
    } catch (error) {
      if (error instanceof Refused) return { ok: false, code: error.code };
      throw error;
    }
  },
});
