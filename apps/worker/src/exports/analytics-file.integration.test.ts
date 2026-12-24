import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { ANALYTICS_EXPORT_COLUMNS, writeAnalyticsFile } from './analytics-file';
import { REVENUE_COLUMNS } from './billing-file';

// The A34 analytics file on PostgreSQL, read as the worker (MOD-18-API-05b, P-0965; rules 12 and
// 13): the markets tab over this run's members in two reserved test countries (QY with 12 sign-ups,
// QZ with 3), read with the scopes the requester held. QY's admin sees QY only; a global one sees
// QZ's 3 as `<10`. The members are removed after.

describe.skipIf(!databaseTestsReady)('the analytics export file on PostgreSQL (P-0965)', () => {
  let database: Database;
  let owner: postgres.Sql;
  let dir: string;
  const ids: string[] = [];
  const day = '2026-12-02';
  const query = { from: '2026-12-01', to: '2026-12-03' };

  beforeAll(async () => {
    database = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local', max: 1 });
    owner = postgres(migrationUrl!, { max: 1 });
    dir = await mkdtemp(join(tmpdir(), 'analytics-export-'));
    const run = crypto.randomUUID().slice(0, 8);
    for (const [country, n] of [
      ['QY', 12],
      ['QZ', 3],
    ] as const) {
      for (let i = 0; i < n; i += 1) {
        const [row] = await owner<{ id: string }[]>`
          INSERT INTO users (email, country, created_at)
          VALUES (${`p965.${run}.${country.toLowerCase()}.${i}@example.test`}, ${country}, ${`${day}T10:00:00Z`})
          RETURNING id::text AS id`;
        ids.push(row!.id);
      }
    }
  });

  afterAll(async () => {
    await owner`DELETE FROM users WHERE id = ANY(${`{${ids.join(',')}}`}::uuid[])`;
    await owner.end();
    await database.close();
    await rm(dir, { recursive: true, force: true });
  });

  const lines = async (scopes: { kind: string; value: string | null }[]) => {
    const path = join(dir, `${crypto.randomUUID()}.csv`);
    await writeAnalyticsFile(database, path, { tab: 'markets', query, scopes: scopes as never });
    return (await readFile(path, 'utf8')).trimEnd().split('\r\n');
  };

  test('read with the requester’s scopes (rule 13); a count under 10 is <10, never the figure (rule 12)', async () => {
    const qy = await lines([{ kind: 'country', value: 'QY' }]);
    expect(qy[0]).toBe(ANALYTICS_EXPORT_COLUMNS.join(','));
    expect(qy).toContain('markets,QY,rows.signups,12,,');
    expect(qy.some((l) => l.includes(',QZ,'))).toBe(false);

    const all = await lines([{ kind: 'global', value: null }]);
    expect(all).toContain('markets,QY,rows.signups,12,,');
    expect(all).toContain('markets,QZ,rows.signups,<10,,');
    expect(all.join('\n')).not.toMatch(/QZ,rows\.signups,3/);
  });

  test('every tab writes its file: the five A34 reads as metric rows, Revenue as A23’s daily rows', async () => {
    const write = async (tab: string, q: Record<string, unknown>) => {
      const path = join(dir, `${tab}-${crypto.randomUUID()}.csv`);
      const file = await writeAnalyticsFile(database, path, {
        tab: tab as never,
        query: q,
        scopes: [{ kind: 'country', value: 'QY' }],
      });
      return { file, lines: (await readFile(path, 'utf8')).trimEnd().split('\r\n') };
    };
    for (const [tab, q] of [
      ['funnel', { ...query, within_days: '30', breakdown: 'country' }],
      ['retention', { ...query, cohort: 'week', metric: 'signup', periods: '2' }],
      ['matching_health', { ...query, country: 'QY' }],
      ['safety', { ...query, country: 'QY' }],
    ] as const) {
      const { file, lines } = await write(tab, q);
      expect(lines[0]).toBe(ANALYTICS_EXPORT_COLUMNS.join(','));
      expect(file.rowCount).toBeGreaterThan(0);
      expect(lines.slice(1).every((l) => l.startsWith(`${tab},`))).toBe(true);
    }
    // The funnel's QY sign-ups are this run's 12: a figure, not suppressed.
    const funnel = await write('funnel', { ...query, within_days: '30' });
    expect(funnel.lines).toContain('funnel,signup,total.members,12,,');
    const revenue = await write('revenue', { ...query, include_sandbox: 'false' });
    expect(revenue.lines[0]).toBe(REVENUE_COLUMNS.join(','));
  });
});
