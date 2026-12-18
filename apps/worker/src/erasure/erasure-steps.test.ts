import { describe, expect, test } from 'bun:test';
import { errorLabel, productionRefusals } from '../jobs/erasure-run';
import { ERASURE_MANIFEST } from './manifest';
import { isCovered, isNamed, NAMED_DELETES, NAMED_STEP_TABLES, plainDeletes } from './steps';

// The erasure steps cover the manifest (MOD-16-WRK-02 part two, P-0697): every row is a plain
// delete, covered by another row's delete, or done by a named step, so a row added to the manifest
// without a step fails here.

describe('the erasure steps', () => {
  test('every manifest row is a plain delete, covered, or handled by a named step', () => {
    const orphans = ERASURE_MANIFEST.filter(
      (row) => isNamed(row) && !isCovered(row) && !(row.table in NAMED_STEP_TABLES),
    ).map((row) => `${row.table} (${row.action})`);
    expect(orphans).toEqual([]);
  });

  test('every named delete is a delete row of the manifest, and every named table has a row', () => {
    for (const table of NAMED_DELETES) {
      expect(ERASURE_MANIFEST.some((row) => row.table === table && row.action === 'delete')).toBe(
        true,
      );
    }
    const tables = new Set(ERASURE_MANIFEST.map((row) => row.table));
    expect(Object.keys(NAMED_STEP_TABLES).filter((table) => !tables.has(table))).toEqual([]);
  });

  test('the plain deletes never touch a kept, named or covered row', () => {
    const plain = plainDeletes();
    expect(plain.length).toBeGreaterThan(50);
    for (const { table } of plain) {
      expect(NAMED_DELETES.has(table)).toBe(false);
      expect(['users', 'consent_records', 'account_deletions', 'reports']).not.toContain(table);
    }
    expect(plain).toContainEqual({ table: 'analytics_events', column: 'user_id' });
    expect(plain).toContainEqual({ table: 'inbox_items', column: 'user_id' });
    expect(plain).not.toContainEqual({ table: 'pending_actions', column: 'target_ref' });
  });
});

describe('the production gate and the error label', () => {
  test('outside local, test and staging each open item refuses; those three run', () => {
    expect(productionRefusals('production', { tombstoneRuled: false, unsignedCounsel: 3 })).toEqual(
      [
        'the tombstone (GAP-DB06-01, TRX-094) is not ruled',
        "3 erasure manifest rows await counsel's signature",
      ],
    );
    expect(productionRefusals('production', { tombstoneRuled: true, unsignedCounsel: 0 })).toEqual(
      [],
    );
    expect(productionRefusals('production').length).toBe(2);
    expect(productionRefusals('staging', { tombstoneRuled: false, unsignedCounsel: 3 })).toEqual(
      [],
    );
    expect(productionRefusals('local', { tombstoneRuled: false, unsignedCounsel: 3 })).toEqual([]);
    expect(productionRefusals('test', { tombstoneRuled: false, unsignedCounsel: 3 })).toEqual([]);
    // Fail closed (review of #677): anything not on the list is gated like production.
    for (const appEnv of ['', 'dev', 'demo', 'prod', 'Production']) {
      expect(
        productionRefusals(appEnv, { tombstoneRuled: false, unsignedCounsel: 1 }),
      ).toHaveLength(2);
    }
  });

  test('an error keeps its code and class, never its message', () => {
    const pg = Object.assign(new Error('Key (email)=(someone@example.test) already exists'), {
      code: '23505',
    });
    expect(errorLabel(pg)).toBe('23505 Error');
    expect(errorLabel(new TypeError('member 123 broke'))).toBe('TypeError');
    expect(errorLabel('text')).toBe('string');
  });
});
