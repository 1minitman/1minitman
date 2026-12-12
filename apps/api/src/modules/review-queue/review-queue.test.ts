import { describe, expect, test } from 'bun:test';
import type { Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  createQueueRegistry,
  heldByOther,
  moderationCaseReassigner,
  QueueRegistryError,
  scopeCondition,
} from './index';
import { uuidArray, wordArray } from './infrastructure/case-claims';

// The shared review queue without a database (MOD-04-API-05, TRX-206; R16, R29).

const render = (fragment: SQL) => new PgDialect().sqlToQuery(fragment);

describe('the queue registry', () => {
  test('a queue per key and case kind; a second claim on either fails at start-up', () => {
    const registry = createQueueRegistry();
    registry.register({
      key: 'media_review',
      caseKinds: ['media_review'],
      permission: 'media.moderate',
    });
    expect(registry.byKey('media_review')?.permission).toBe('media.moderate');
    expect(registry.byCaseKind('media_review')?.key).toBe('media_review');
    expect(registry.byCaseKind('report')).toBeUndefined();
    expect(() =>
      registry.register({ key: 'media_review', caseKinds: [], permission: 'x' }),
    ).toThrow(QueueRegistryError);
    expect(() =>
      registry.register({ key: 'other', caseKinds: ['media_review'], permission: 'x' }),
    ).toThrow(QueueRegistryError);
  });
});

describe('claim rules', () => {
  const now = new Date('2026-12-12T10:00:00Z');
  const claim = (by: string | null, minutesAgo: number) => ({
    status: 'claimed' as const,
    claimed_by: by,
    claimed_at: new Date(now.getTime() - minutesAgo * 60_000).toISOString(),
  });

  test("another reviewer's claim holds until the timeout; one's own never blocks", () => {
    expect(heldByOther(claim('b', 10), 'a', 30, now)).toBe(true);
    expect(heldByOther(claim('b', 31), 'a', 30, now)).toBe(false);
    expect(heldByOther(claim('a', 10), 'a', 30, now)).toBe(false);
    expect(
      heldByOther({ status: 'queued', claimed_by: null, claimed_at: null }, 'a', 30, now),
    ).toBe(false);
  });

  test('a list keeps to the admin scopes: global, country, queue, own; city and none see nothing', () => {
    const columns = { country: sql`c.country`, queue: sql`c.kind`, claimedBy: sql`c.claimed_by` };
    expect(render(scopeCondition([{ kind: 'global', value: null }], 'a', columns)).sql).toBe(
      'true',
    );
    const mixed = render(
      scopeCondition(
        [
          { kind: 'country', value: 'NG' },
          { kind: 'queue', value: 'media_review' },
          { kind: 'own', value: null },
        ],
        'a',
        columns,
      ),
    );
    expect(mixed.sql).toBe('(c.country = $1 OR c.kind = $2 OR c.claimed_by = $3::uuid)');
    expect(mixed.params).toEqual(['NG', 'media_review', 'a']);
    expect(render(scopeCondition([{ kind: 'city', value: 'lagos' }], 'a', columns)).sql).toBe(
      'false',
    );
    expect(render(scopeCondition([], 'a', columns)).sql).toBe('false');
    // `own` needs a holder column; without one it adds nothing.
    expect(
      render(scopeCondition([{ kind: 'own', value: null }], 'a', { ...columns, claimedBy: null }))
        .sql,
    ).toBe('false');
  });

  test('lists travel as one array parameter; free text is refused', () => {
    expect(render(uuidArray(['x', 'y'])).params).toEqual(['{x,y}']);
    expect(render(wordArray(['media_review'])).params).toEqual(['{media_review}']);
    expect(() => wordArray(['a,b'])).toThrow();
  });
});

describe('the moderation_case reassigner (MOD-01 rule 41)', () => {
  test("a leaver's claims go back to the queue, or to the admin picked", async () => {
    const statements: string[] = [];
    const tx = {
      execute: (query: SQL) => {
        statements.push(render(query).sql);
        return Promise.resolve([{ id: 'c1' }, { id: 'c2' }]);
      },
    } as unknown as Tx;
    expect(moderationCaseReassigner.kind).toBe('moderation_case');
    expect(
      await moderationCaseReassigner.reassign(tx, {
        adminId: 'a',
        reassignTo: null,
        approvalId: 'p',
      }),
    ).toBe(2);
    expect(statements[0]).toContain("status = 'queued'");
    await moderationCaseReassigner.reassign(tx, { adminId: 'a', reassignTo: 'b', approvalId: 'p' });
    expect(statements[1]).toContain('assigned_by');
  });
});
