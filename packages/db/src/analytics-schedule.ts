import { type SQL, sql } from 'drizzle-orm';

// A34 schedules' next run (MOD-18 rule 19; P-0955), shared by the API, which sets it when a
// schedule is saved, and the worker's `exports.scheduled`, which moves it on after each run (P-0956).

export interface ScheduleCalendar {
  frequency: 'daily' | 'weekly' | 'monthly';
  run_time_local: string;
  run_weekday: number | null;
  run_monthday: number | null;
  timezone: string;
}

/**
 * Rule 19: the next run after now, at `run_time_local` in `timezone` (a wall-clock time, so a
 * DST change moves the instant, not the hour): today or tomorrow (daily), the next `run_weekday`
 * (weekly, 1 = Monday), or the next `run_monthday` (monthly, 1–28, so every month has it).
 */
export const scheduleNextRunAt = (c: ScheduleCalendar): SQL => {
  const local = sql`(now() AT TIME ZONE ${c.timezone})`;
  const today = sql`(${local})::date`;
  const at = (day: SQL) => sql`(${day} + ${c.run_time_local}::time)`;
  const first =
    c.frequency === 'daily'
      ? at(today)
      : c.frequency === 'weekly'
        ? at(
            sql`(${today} + ((${c.run_weekday}::int - extract(isodow FROM ${today})::int + 7) % 7))`,
          )
        : at(sql`(date_trunc('month', ${today})::date + (${c.run_monthday}::int - 1))`);
  const step =
    c.frequency === 'daily'
      ? sql`interval '1 day'`
      : c.frequency === 'weekly'
        ? sql`interval '7 days'`
        : sql`interval '1 month'`;
  return sql`(CASE WHEN ${first} > ${local} THEN ${first} ELSE ${first} + ${step} END) AT TIME ZONE ${c.timezone}`;
};
