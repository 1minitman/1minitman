import { describe, expect, it } from 'vitest';
import {
  actionsFor,
  addWeeks,
  citySource,
  mondayOf,
  parseDay,
  spotlightSearch,
  turnsOf,
  weekLabel,
  type SpotlightTurn,
} from './spotlight';

describe('A24 Spotlight (P-0894)', () => {
  it('finds the Monday of the ISO week, in UTC', () => {
    expect(mondayOf(new Date('2026-12-24T12:00:00Z'))).toBe('2026-12-21');
    expect(mondayOf(new Date('2026-12-21T00:00:00Z'))).toBe('2026-12-21');
    // Sunday belongs to the week that started six days before.
    expect(mondayOf(new Date('2026-12-27T23:59:59Z'))).toBe('2026-12-21');
    // Across a year: 1 Jan 2027 is a Friday.
    expect(mondayOf(new Date('2027-01-01T08:00:00Z'))).toBe('2026-12-28');
  });

  it('moves by whole weeks across months and years', () => {
    expect(addWeeks('2026-12-28', 1)).toBe('2027-01-04');
    expect(addWeeks('2027-01-04', -1)).toBe('2026-12-28');
    expect(addWeeks('2026-02-23', 1)).toBe('2026-03-02');
  });

  it('reads only real calendar dates', () => {
    expect(parseDay('2026-12-21')?.toISOString()).toBe('2026-12-21T00:00:00.000Z');
    expect(parseDay('2026-02-30')).toBeUndefined();
    expect(parseDay('2026-1-05')).toBeUndefined();
    expect(parseDay('soon')).toBeUndefined();
  });

  it('keeps a valid week (as its Monday), city and rotation in the URL', () => {
    expect(spotlightSearch({ week: '2026-12-24', city_id: '17', rotation: '2' })).toEqual({
      week: '2026-12-21',
      city_id: 17,
      rotation: 2,
    });
    expect(spotlightSearch({ week: '2026-13-01', city_id: '-3', rotation: '4' })).toEqual({});
    expect(spotlightSearch({ city_id: '1.5', rotation: 0 })).toEqual({});
  });

  it('shows the week as a UTC date', () => {
    expect(weekLabel('2026-12-21')).toBe('21 Dec 2026');
  });

  it('takes the cities from markets, else the city scopes, else a typed id', () => {
    const scopes = [
      { kind: 'city', value: '9' },
      { kind: 'country', value: 'NG' },
      { kind: 'city', value: '4' },
      { kind: 'city', value: '9' },
    ];
    expect(citySource(true, scopes)).toEqual({ kind: 'markets' });
    expect(citySource(false, scopes)).toEqual({ kind: 'scopes', ids: [4, 9] });
    expect(citySource(false, [{ kind: 'global', value: null }])).toEqual({ kind: 'field' });
    expect(citySource(false, [{ kind: 'country', value: 'GH' }])).toEqual({ kind: 'field' });
  });

  it('offers skip and cancel on a scheduled turn only', () => {
    expect(actionsFor({ status: 'scheduled' })).toEqual(['skip', 'cancel']);
    for (const status of ['live', 'done', 'skipped', 'cancelled'] as const) {
      expect(actionsFor({ status })).toEqual([]);
    }
  });

  it("keeps a rotation's turns in the API's order", () => {
    const turn = (id: string, turn_no: number) => ({ id, turn_no }) as SpotlightTurn;
    const turns = [turn('a', 1), turn('b', 2), turn('c', 1)];
    expect(turnsOf(turns, 1).map((item) => item.id)).toEqual(['a', 'c']);
    expect(turnsOf(turns, 3)).toEqual([]);
  });
});
