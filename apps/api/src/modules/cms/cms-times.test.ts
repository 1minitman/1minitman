import { describe, expect, test } from 'bun:test';
import {
  CMS_TIME_COLUMNS,
  cursorInstant,
  isCursorInstant,
  isoInstant,
} from './infrastructure/cms-store';

// The A28 store's instants (#562): raw `SELECT *` reads give timestamptz back as Postgres text,
// and the contract declares ISO 8601.
describe('isoInstant', () => {
  test('a Date and Postgres timestamptz text become ISO 8601', () => {
    expect(isoInstant(new Date('2026-12-16T12:00:00.100Z'))).toBe('2026-12-16T12:00:00.100Z');
    expect(isoInstant('2026-12-16 12:00:00.1+00')).toBe('2026-12-16T12:00:00.100Z');
    expect(isoInstant('2026-12-16 12:00:00+05:30')).toBe('2026-12-16T06:30:00.000Z');
    expect(isoInstant('2026-12-16 12:00:00.123456-03')).toBe('2026-12-16T15:00:00.123Z');
    expect(isoInstant('2026-12-16T12:00:00+00:00')).toBe('2026-12-16T12:00:00.000Z');
  });

  test('anything else throws, never passes through', () => {
    for (const value of [17, 'soon', '2026-12-16', '2026-13-40 12:00:00+00', new Date('x'), {}]) {
      expect(() => isoInstant(value)).toThrow('not an instant');
    }
  });

  test('the time columns are listed, not guessed from a suffix', () => {
    expect(CMS_TIME_COLUMNS.has('updated_at')).toBe(true);
    expect(CMS_TIME_COLUMNS.has('visible_from')).toBe(true);
    expect(CMS_TIME_COLUMNS.has('format_at')).toBe(false);
  });

  test("a cursor keeps the column's microseconds; a forged one is refused (#562 review)", () => {
    expect(cursorInstant('2026-12-16 12:00:00.123456+00')).toBe('2026-12-16 12:00:00.123456+00');
    expect(cursorInstant(new Date('2026-12-16T12:00:00.123Z'))).toBe('2026-12-16T12:00:00.123Z');
    expect(() => cursorInstant(42)).toThrow('not an instant');
    for (const ok of ['2026-12-16 12:00:00.123456+00', '2026-12-16T12:00:00.123Z']) {
      expect(isCursorInstant(ok)).toBe(true);
    }
    for (const bad of ['', 'now', "2026-12-16'; --", '2026-13-40 12:00:00+00', '2026-12-16']) {
      expect(isCursorInstant(bad)).toBe(false);
    }
  });
});
