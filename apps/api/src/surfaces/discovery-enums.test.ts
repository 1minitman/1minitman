import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as contracts from '@1minitman/contracts';
import * as db from '@1minitman/db/schema';

// The MOD-07 contract value lists mirror the database's enums and CHECKs (MOD-07-API-01, P-0425):
// the contracts package does not depend on the database package, so the API, which has both,
// pins them equal. A migration that changes one of these fails here until the contract follows.

describe('MOD-07 contract enums equal the database values', () => {
  test.each([
    ['reaction_t', contracts.REACTION_KINDS, db.REACTION_KINDS],
    ['feed_surface_t', contracts.FEED_SURFACES, db.FEED_SURFACES],
    ['match_kind_t', contracts.MATCH_KINDS, db.MATCH_KINDS],
    ['match_status_t', contracts.MATCH_STATUSES, db.MATCH_STATUSES],
    ['presence_t', contracts.PRESENCES, db.PRESENCES],
    ['spotlight_rotations.status', contracts.SPOTLIGHT_STATUSES, db.SPOTLIGHT_STATUSES],
  ] as const)('%s', (_name, contract, database) => {
    expect([...contract]).toEqual([...database]);
  });

  test('the deck tabs are feed surfaces', () => {
    for (const tab of contracts.DECK_TABS) expect(db.FEED_SURFACES).toContain(tab);
  });

  test('the likes sort and kinds match the partner_preferences CHECKs (migration 0001)', () => {
    const sql = readFileSync(
      fileURLToPath(
        new URL('../../../../packages/db/migrations/0001_baseline_v3_4.sql', import.meta.url),
      ),
      'utf8',
    );
    const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(',');
    expect(sql).toContain(`CHECK (likes_sort IN (${list(contracts.LIKES_SORTS)}))`);
    expect(sql).toContain(`CHECK (likes_kinds <@ ARRAY[${list(contracts.LIKES_KINDS)}]::text[]`);
  });
});
