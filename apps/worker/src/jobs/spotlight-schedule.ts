import {
  spotlightConfig,
  spotlightEligibleSql,
  withWorkerTx,
  type Database,
  type SpotlightConfig,
  type Tx,
} from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { defineJob } from '../platform/job';
import type { Logger } from '../platform/logger';
import {
  addDays,
  isoWeekStart,
  rotationDays,
  slotCount,
  slotOf,
  slotStartMinutes,
} from './spotlight-plan';

export interface ScheduleOptions {
  logger: Logger;
  /** The planning instant; now by default. */
  now?: Date;
  /** Tests only: plan these members alone (the database is shared in CI). */
  onlyUserIds?: readonly string[];
}

export interface ScheduleOutcome {
  off: SpotlightConfig['off'];
  planned: number;
}

type Candidate = {
  id: string;
  city_id: number | null;
  tz: string;
  priority: boolean;
};

/**
 * Plans one rotation (rule 23): every eligible member entitled to this turn and not planned yet gets
 * a `scheduled` turn in their city's local peak window. Members are appended after the city's
 * existing positions (priority first, then a stable shuffle), so a rerun changes nothing it planned
 * before. A turn whose start has passed is not planned.
 */
const planRotation = async (
  tx: Tx,
  rotation: { weekStart: string; turnNo: number; day: string },
  config: SpotlightConfig,
  options: ScheduleOptions & { now: Date },
): Promise<number> => {
  const window = config.peakWindow!;
  const turnMinutes = config.turnMinutes!;
  const slots = slotCount(window, turnMinutes);
  if (slots < 1) return 0;
  const scope = options.onlyUserIds
    ? sql`AND u.id = ANY(${`{${options.onlyUserIds.join(',')}}`}::uuid[])`
    : sql``;
  const candidates = await tx.execute<Candidate>(sql`
    SELECT u.id::text AS id, p.city_id, coalesce(c.timezone, p.timezone) AS tz,
           (${config.goldPriority} AND coalesce((SELECT (re.value #>> '{}')::boolean
                FROM role_entitlements re
               WHERE re.role = u.role AND re.entitlement_key = 'spotlight.priority'), false))
             AS priority
      FROM users u
      JOIN profiles p ON p.user_id = u.id
      LEFT JOIN cities c ON c.id = p.city_id
     WHERE ${spotlightEligibleSql('u')}
       AND coalesce((SELECT (re.value #>> '{}')::int FROM role_entitlements re
                      WHERE re.role = u.role AND re.entitlement_key = 'spotlight.turns_per_week'),
                    0) >= ${rotation.turnNo}
       AND NOT EXISTS (SELECT 1 FROM spotlight_rotations r
                        WHERE r.user_id = u.id AND r.week_start = ${rotation.weekStart}::date
                          AND r.turn_no = ${rotation.turnNo})
       ${scope}
     ORDER BY priority DESC, md5(u.id::text || ${rotation.weekStart} || ${rotation.turnNo})`);
  if (candidates.length === 0) return 0;
  // A city's group; members with no city are grouped by their own timezone.
  const groupOf = (c: { city_id: number | null; tz: string }) =>
    c.city_id === null ? `none:${c.tz}` : `city:${c.city_id}`;
  const existing = await tx.execute<{
    city_id: number | null;
    tz: string;
    n: number;
    top: number;
  }>(sql`
    SELECT r.city_id, coalesce(c.timezone, p.timezone) AS tz, count(*)::int AS n,
           coalesce(max(r.position), 0)::int AS top
      FROM spotlight_rotations r
      JOIN profiles p ON p.user_id = r.user_id
      LEFT JOIN cities c ON c.id = r.city_id
     WHERE r.week_start = ${rotation.weekStart}::date AND r.turn_no = ${rotation.turnNo}
     GROUP BY r.city_id, coalesce(c.timezone, p.timezone)`);
  const groups = new Map<string, Candidate[]>();
  for (const c of candidates) groups.set(groupOf(c), [...(groups.get(groupOf(c)) ?? []), c]);
  let planned = 0;
  for (const [key, members] of groups) {
    const before = existing.filter((e) => groupOf(e) === key);
    const already = before.reduce((sum, e) => sum + e.n, 0);
    const top = before.reduce((max, e) => Math.max(max, e.top), 0);
    const total = already + members.length;
    for (const [i, member] of members.entries()) {
      const position = top + i + 1;
      const minutes = slotStartMinutes(window, slotOf(already + i + 1, total, slots), turnMinutes);
      const inserted = await tx.execute<{ id: string }>(sql`
        INSERT INTO spotlight_rotations (user_id, week_start, turn_no, is_priority, city_id,
                                         starts_at, ends_at, position)
        SELECT ${member.id}::uuid, ${rotation.weekStart}::date, ${rotation.turnNo},
               ${member.priority}, ${member.city_id}, s.at,
               s.at + make_interval(mins => ${turnMinutes}), ${position}
          FROM (SELECT (${rotation.day}::date + make_interval(mins => ${minutes}))
                         AT TIME ZONE ${member.tz} AS at) s
         WHERE s.at > ${options.now.toISOString()}::timestamptz
        ON CONFLICT (user_id, week_start, turn_no) DO NOTHING
        RETURNING id`);
      planned += inserted.length;
    }
  }
  return planned;
};

/**
 * `spotlight.schedule` (plan §6, rule 23; TRX-240): plans the rotations of the current and next ISO
 * week still ahead. Off while the `spotlight.enabled` flag is off or the owner has not set
 * `spotlight.peak_window` or `spotlight.turn_minutes` (GAP-MOD07-05): it plans nothing and says so.
 */
export const scheduleSpotlight = async (
  database: Database,
  options: ScheduleOptions,
): Promise<ScheduleOutcome> => {
  const now = options.now ?? new Date();
  const config = await withWorkerTx(database, spotlightConfig);
  if (config.off) {
    options.logger.info('spotlight is off: nothing planned', { reason: config.off });
    return { off: config.off, planned: 0 };
  }
  let planned = 0;
  const thisWeek = isoWeekStart(now);
  for (const weekStart of [thisWeek, addDays(thisWeek, 7)]) {
    for (const { turnNo, day } of rotationDays(
      weekStart,
      config.weekdays,
      config.rotationsPerWeek,
    )) {
      planned += await withWorkerTx(database, (tx) =>
        planRotation(tx, { weekStart, turnNo, day }, config, { ...options, now }),
      );
    }
  }
  return { off: null, planned };
};

/** `spotlight.schedule`: daily at 00:15 UTC (`worker_jobs.cron`, migration 0070). */
export const spotlightSchedule = defineJob({
  name: 'spotlight.schedule',
  async handle(_payload, { database, logger }) {
    const outcome = await scheduleSpotlight(database, { logger });
    logger.info('spotlight schedule run', { ...outcome });
  },
});
