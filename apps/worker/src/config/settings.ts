import type { Database } from '@1minitman/db';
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
