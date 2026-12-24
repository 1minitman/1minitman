import type { AdminSpotlightTurnSchema } from '@1minitman/contracts';
import type { z } from 'zod';

// A24's Spotlight screen (MOD-07-ADM-02, P-0894; TRX-669; coordinator, 24 Dec 2026): a rotation
// week (its Monday, UTC) and a city choose the turns; tabs show rotation 1, 2 and 3 by number only,
// as the rotation days, peak window and turn length are not settled (GAP-MOD07-05, GAP-MOD07-29).
// A `scheduled` turn may be skipped or cancelled with a reason (TRX-244); the rest are read-only.

export type SpotlightTurn = z.infer<typeof AdminSpotlightTurnSchema>;
export type SpotlightAction = 'skip' | 'cancel';

export const ROTATIONS = [1, 2, 3] as const;
export type Rotation = (typeof ROTATIONS)[number];

export interface SpotlightSearch {
  week?: string;
  city_id?: number;
  rotation?: Rotation;
}

const DAY_MS = 86_400_000;

const pad = (value: number) => String(value).padStart(2, '0');
const isoDay = (date: Date) =>
  `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;

/** A calendar date `YYYY-MM-DD` that exists, as a UTC midnight; undefined otherwise. */
export const parseDay = (value: string): Date | undefined => {
  if (value.length !== 10 || value[4] !== '-' || value[7] !== '-') return undefined;
  const [year, month, day] = [value.slice(0, 4), value.slice(5, 7), value.slice(8, 10)].map(
    Number,
  ) as [number, number, number];
  if (![year, month, day].every(Number.isInteger)) return undefined;
  const date = new Date(Date.UTC(year, month - 1, day));
  return isoDay(date) === value ? date : undefined;
};

/** The Monday (UTC) of the ISO week holding `date`. */
export const mondayOf = (date: Date): string => {
  const midnight = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  const weekday = (new Date(midnight).getUTCDay() + 6) % 7; // Monday 0 … Sunday 6
  return isoDay(new Date(midnight - weekday * DAY_MS));
};

/** The Monday `weeks` weeks from the Monday `week`. */
export const addWeeks = (week: string, weeks: number): string =>
  isoDay(new Date(parseDay(week)!.getTime() + weeks * 7 * DAY_MS));

/** The URL keeps a real date (moved to its Monday), a positive city id and a rotation 1–3. */
export const spotlightSearch = (raw: Record<string, unknown>): SpotlightSearch => {
  const search: SpotlightSearch = {};
  const day = typeof raw.week === 'string' ? parseDay(raw.week) : undefined;
  if (day) search.week = mondayOf(day);
  const city = Number(raw.city_id);
  if (Number.isInteger(city) && city > 0) search.city_id = city;
  const rotation = Number(raw.rotation);
  if (rotation === 1 || rotation === 2 || rotation === 3) search.rotation = rotation;
  return search;
};

type Scope = { kind: string; value: string | null };

/**
 * Where the city choices come from (coordinator, 24 Dec 2026): the markets city list for a
 * `config.markets` holder; else the cities the admin holds `spotlight.manage` in; else a city id
 * typed in, with a note that the list needs Markets access.
 */
export type CitySource =
  { kind: 'markets' } | { kind: 'scopes'; ids: number[] } | { kind: 'field' };

export const citySource = (holdsMarkets: boolean, scopes: readonly Scope[]): CitySource => {
  if (holdsMarkets) return { kind: 'markets' };
  const ids = [
    ...new Set(
      scopes
        .filter((scope) => scope.kind === 'city' && scope.value !== null)
        .map((scope) => Number(scope.value))
        .filter((id) => Number.isInteger(id) && id > 0),
    ),
  ].sort((a, b) => a - b);
  return ids.length > 0 ? { kind: 'scopes', ids } : { kind: 'field' };
};

/** Only a scheduled turn can be skipped or cancelled (TRX-244). */
export const actionsFor = (turn: Pick<SpotlightTurn, 'status'>): SpotlightAction[] =>
  turn.status === 'scheduled' ? ['skip', 'cancel'] : [];

/** The turns of one rotation, in the API's order (position, then start). */
export const turnsOf = (turns: readonly SpotlightTurn[], rotation: Rotation) =>
  turns.filter((turn) => turn.turn_no === rotation);

/** "21 Dec 2026": a rotation week's Monday as a UTC calendar date, whatever the admin's zone. */
export const weekLabel = (week: string) =>
  new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(parseDay(week)!);
