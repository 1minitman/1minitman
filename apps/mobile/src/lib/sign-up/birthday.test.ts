import { ADULT_AGE, birthLabel, digitsOnly, parseBirth } from './birthday';

const today = new Date('2026-12-12T10:00:00Z');
const birth = (day: string, month: string, year: string) => parseBirth({ day, month, year }, today);

describe('C1 birthday rules', () => {
  it('keeps digits only, up to the field length', () => {
    expect(digitsOnly('1a4', 2)).toBe('14');
    expect(digitsOnly(' 19-99 ', 4)).toBe('1999');
    expect(digitsOnly('20261', 4)).toBe('2026');
  });

  it('makes the ISO date and the age, counted on the day in UTC', () => {
    expect(birth('14', '3', '1999')).toEqual({
      iso: '1999-03-14',
      year: 1999,
      month: 3,
      day: 14,
      age: 27,
    });
    // The 18th birthday is today: an adult. Tomorrow: still 17.
    expect(birth('12', '12', '2008')?.age).toBe(ADULT_AGE);
    expect(birth('13', '12', '2008')?.age).toBe(17);
    expect(birth('31', '1', '2000')?.age).toBe(26);
  });

  it('refuses what is not a whole, real, past date', () => {
    expect(birth('', '3', '1999')).toBeNull();
    expect(birth('14', '3', '99')).toBeNull();
    expect(birth('14', '13', '1999')).toBeNull();
    expect(birth('0', '3', '1999')).toBeNull();
    expect(birth('31', '4', '1999')).toBeNull();
    expect(birth('29', '2', '2001')).toBeNull();
    expect(birth('29', '2', '2000')?.iso).toBe('2000-02-29');
    expect(birth('1', '1', '1899')).toBeNull();
    expect(birth('13', '12', '2026')).toBeNull();
    expect(birth('1a', '3', '1999')).toBeNull();
  });

  it('labels the date in the locale', () => {
    expect(birthLabel(birth('14', '3', '1999')!, 'en')).toBe('14 March 1999');
  });
});
