import { describe, expect, test } from 'bun:test';
import { mapDatabaseRefusal, sectionIssues, statusAfterEdit, STEPS } from './domain/content';

// MOD-15-API-02 (P-0571): the pure content rules, and the mapping of the workflow's database
// refusals, whether the driver's error comes alone or as the `cause` of the query builder's.

const pg = (code: string, message: string) => Object.assign(new Error(message), { code });
const wrapped = (inner: Error) => Object.assign(new Error('Failed query'), { cause: inner });

describe('mapDatabaseRefusal', () => {
  test('maps the workflow refusals, alone or wrapped', () => {
    for (const wrap of [(e: Error) => e, wrapped]) {
      expect(
        mapDatabaseRefusal(
          wrap(
            pg(
              '42501',
              'content workflow: two-person rule, the approver cannot be the last editor',
            ),
          ),
        )?.code,
      ).toBe('permission');
      expect(
        mapDatabaseRefusal(
          wrap(
            pg(
              '23514',
              'content workflow: site_pages (pcm) needs a native-speaker review before publishing',
            ),
          ),
        )?.code,
      ).toBe('validation');
      expect(
        mapDatabaseRefusal(
          wrap(
            pg('23514', 'content workflow: in_review -> published is not allowed on site_pages'),
          ),
        ),
      ).toEqual({
        code: 'illegal_state',
        detail: 'in_review -> published is not allowed on site_pages',
      });
      expect(mapDatabaseRefusal(wrap(pg('23505', 'duplicate key')))?.code).toBe('duplicate');
    }
  });

  test('anything else is not mapped', () => {
    expect(mapDatabaseRefusal(pg('42501', 'site_pages is append-only'))).toBeNull();
    expect(mapDatabaseRefusal(pg('23514', 'some other check'))).toBeNull();
    expect(mapDatabaseRefusal(new Error('no code'))).toBeNull();
    expect(mapDatabaseRefusal(undefined)).toBeNull();
  });
});

describe('content rules', () => {
  test('an edit of an approved, scheduled or published item is a draft; others keep their status', () => {
    expect(['approved', 'scheduled', 'published'].map((s) => statusAfterEdit(s as never))).toEqual([
      'draft',
      'draft',
      'draft',
    ]);
    expect(['draft', 'in_review', 'archived'].map((s) => statusAfterEdit(s as never))).toEqual([
      'draft',
      'in_review',
      'archived',
    ]);
  });

  test('the steps start from the statuses the guard allows', () => {
    expect(STEPS.publish.from).toEqual(['approved', 'scheduled']);
    expect(STEPS.unpublish).toMatchObject({ from: ['published'], to: 'archived' });
  });

  test('rule 5: two ink bands at most, exactly one h1 source; a missing block is reported', () => {
    const h1 = { surface: 'bg', kind: 'page_header', inline: { title: 'T' } };
    expect(sectionIssues([h1])).toEqual([]);
    expect(
      sectionIssues([
        h1,
        ...[1, 2, 3].map(() => ({
          surface: 'ink_band',
          kind: 'rich_text',
          inline: { body: 'b', width: 'wide' },
        })),
      ]).map((i) => i.reason),
    ).toEqual(['too_many_ink_bands']);
    expect(sectionIssues([{ surface: 'bg', kind: null }]).map((i) => i.reason)).toEqual([
      'not_found',
      'h1_source',
    ]);
  });
});
