import type { Database, QuerySql } from '@1minitman/db';
import { sql } from 'drizzle-orm';

// P-1008 (TRX-784): one way for a job to read a whole-number `remote_config` key when its run
// starts. The key's row carries the same bounds (migration 0290), so the console refuses what this
// would refuse; a value that is missing, not a whole number or out of bounds reads as the coded
// fallback, so a bad edit never stops a job.

export interface WholeSetting {
  key: string;
  fallback: number;
  min: number;
  max: number;
}

/** A whole number within the setting's bounds, else its fallback. */
export const boundedWhole = (value: unknown, setting: WholeSetting): number => {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof number === 'number' &&
    Number.isInteger(number) &&
    number >= setting.min &&
    number <= setting.max
    ? number
    : setting.fallback;
};

/**
 * P-1089 (TRX-865): a key of `value_type` int or number, held to its row's bounds. `whole` keys
 * also need a whole number. Anything else reads as the fallback.
 */
export interface BoundedSetting extends WholeSetting {
  whole: boolean;
}

export const boundedNumber = (value: unknown, setting: BoundedSetting): number => {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof number === 'number' &&
    Number.isFinite(number) &&
    (!setting.whole || Number.isInteger(number)) &&
    number >= setting.min &&
    number <= setting.max
    ? number
    : setting.fallback;
};

/**
 * Reads several keys in one statement (on the pool or in the caller's transaction), each bounded
 * as `boundedNumber`: the same names back, with numbers.
 */
export const readBoundedSettings = async <Name extends string>(
  sql: QuerySql,
  settings: Record<Name, BoundedSetting>,
): Promise<Record<Name, number>> => {
  const entries = Object.entries(settings) as [Name, BoundedSetting][];
  const keys = entries.map(([, setting]) => setting.key);
  const rows = await sql<{ key: string; value: string | null }[]>`
    SELECT key, (value #>> '{}') AS value FROM remote_config WHERE key = ANY(${keys}::text[])`;
  const found = new Map(rows.map((row) => [row.key, row.value]));
  return Object.fromEntries(
    entries.map(([name, setting]) => [
      name,
      boundedNumber(found.get(setting.key) ?? null, setting),
    ]),
  ) as Record<Name, number>;
};

/** Reads the key now (one row); its fallback when the read finds nothing usable. */
export const readWholeSetting = async (
  database: Pick<Database, 'db'>,
  setting: WholeSetting,
): Promise<number> => {
  const [row] = (await database.db.execute(sql`
    SELECT (value #>> '{}') AS value FROM remote_config WHERE key = ${setting.key}`)) as unknown as {
    value: string | null;
  }[];
  return boundedWhole(row?.value ?? null, setting);
};
