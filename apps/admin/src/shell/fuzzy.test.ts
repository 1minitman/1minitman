import { describe, expect, it } from 'vitest';
import { fuzzyFilter, fuzzyScore } from './fuzzy';

const titles = [
  'Overview',
  'Member directory',
  'Media moderation',
  'Black Badge review',
  'Audit log',
  'Roles',
];
const find = (query: string) => fuzzyFilter(query, titles, (title) => title);

describe('fuzzyScore', () => {
  it('matches characters in order, whatever the case, and nothing out of order', () => {
    expect(fuzzyScore('mbr', 'Member directory')).toBeDefined();
    expect(fuzzyScore('MEM', 'Member directory')).toBe(0);
    expect(fuzzyScore('rbm', 'Member directory')).toBeUndefined();
    expect(fuzzyScore('zz', 'Roles')).toBeUndefined();
  });

  it('an empty or blank query matches everything equally', () => {
    expect(fuzzyScore('', 'Roles')).toBe(0);
    expect(fuzzyScore('   ', 'Roles')).toBe(0);
  });
});

describe('fuzzyFilter', () => {
  it('keeps the given order for an empty query', () => {
    expect(find('')).toEqual(titles);
  });

  it('puts a match at the start of the title first', () => {
    expect(find('me')).toEqual(['Member directory', 'Media moderation']);
    expect(find('ro')[0]).toBe('Roles');
  });

  it('finds word initials and ignores spaces in the query', () => {
    expect(find('bbr')[0]).toBe('Black Badge review');
    expect(find('audit l')).toEqual(['Audit log']);
  });

  it('returns nothing when nothing matches', () => {
    expect(find('xyz')).toEqual([]);
  });
});
