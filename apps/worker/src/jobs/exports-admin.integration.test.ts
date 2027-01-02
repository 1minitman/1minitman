import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createDatabase, type Database } from '@1minitman/db';
import { startLocalS3 } from '@1minitman/storage/testing';
import postgres from 'postgres';
import type { ExportStorage } from '../exports/settings';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { matrixCsv } from '../exports/matrix-file';
import {
  claimExport,
  createExportsAdminBuild,
  EXPORT_LEASE_MS,
  readMatrix,
} from './exports-admin-build';
import { createExportsAdminPurge } from './exports-admin-purge';

// exports.admin.build and exports.admin.purge as app_worker, against the local S3 stand-in, never
// a hosted bucket (MOD-01-WRK-02). Done when an exported file re-verifies offline and the file is
// gone after expiry. The job claims among this file's exports only (`onlyIds`, P-1460), so an
// export another suite left queued, dated earlier, is never taken here; the setup rows go in
// through the migration login and are removed again at the end.
const ready = databaseTestsReady && Boolean(migrationUrl);
const VERIFIER = resolve(import.meta.dir, '../../../../scripts/verify-audit-export.mjs');
const LONG_AGO = new Date('2000-01-01T00:00:00Z');

const runVerifier = async (path: string) => {
  const child = Bun.spawn(['node', VERIFIER, path], { stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, out, err };
};

describe.skipIf(!ready)('console exports', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const s3 = startLocalS3();
  const storage = (): ExportStorage => ({
    ok: true,
    target: {
      endpoint: s3.endpoint,
      credentials: { ...s3.credentials, region: 'auto' },
      bucket: 'exports',
    },
  });
  const marker = `wrk02-${crypto.randomUUID()}`;
  let adminId = '';
  let dir = '';
  let from = '';
  let to = '';
  /** `created_at` of this file's first and last audit row, with microseconds. */
  const span = { first: '', last: '' };

  /** This file's exports: the job claims among them only (P-1460). */
  const exportIds: string[] = [];
  const queue = async (
    format: string,
    filters: Record<string, unknown> = { target_type: 'wrk02_test', target_id: marker },
    extra: { status?: string; claimedAt?: Date } = {},
  ) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO admin_exports
        (requested_by, permission_key, module, kind, format, filters, status, claimed_at, created_at)
      VALUES (${adminId}, 'audit.export', 'A07', 'audit_log', ${format},
              ${owner.json({ from, to, include_hashes: true, ...filters } as postgres.JSONValue)},
              ${extra.status ?? 'queued'}, ${extra.claimedAt ?? null}, ${LONG_AGO})
      RETURNING id`;
    exportIds.push(row!.id);
    return row!.id;
  };
  /** An export of another module and kind (TRX-184): no range, CSV unless said. */
  const queueKind = async (module: string, kind: string, format = 'csv') => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO admin_exports
        (requested_by, permission_key, module, kind, format, filters, created_at)
      VALUES (${adminId}, 'audit.export', ${module}, ${kind}, ${format}, '{}'::jsonb, ${LONG_AGO})
      RETURNING id`;
    exportIds.push(row!.id);
    return row!.id;
  };
  const exportRow = async (id: string) => {
    const [row] = await owner<
      {
        status: string;
        row_count: string | null;
        bytes: string | null;
        storage_key: string | null;
        expires_at: Date | null;
        claimed_at: Date | null;
        error: string | null;
      }[]
    >`SELECT status, row_count::text, bytes::text, storage_key, expires_at, claimed_at, error
        FROM admin_exports WHERE id = ${id}`;
    return row!;
  };
  const build = (deps: Partial<Parameters<typeof createExportsAdminBuild>[0]> = {}) =>
    createExportsAdminBuild({ storage, batchRows: 2, onlyIds: [...exportIds], ...deps }).handle(
      {},
      { database: worker, logger: recordingLogger() },
    );
  const stored = (key: string) => s3.objects.get(`exports/${key}`);

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
    dir = await mkdtemp(join(tmpdir(), 'wrk02-'));
    // A leftover of an interrupted run would be claimed first; remove those before starting.
    await owner`DELETE FROM admin_exports WHERE created_at = ${LONG_AGO}`;
    const [admin] = await owner<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name)
      VALUES (${`${marker}@example.test`}, 'Export Test', 'Export Test') RETURNING id`;
    adminId = admin!.id;
    // A narrow range: on CI other suites write audit rows into the same database meanwhile.
    from = new Date(Date.now() - 1_000).toISOString();
    // Text that needs quoting, a formula, a quote in JSON, a large number and an address: the
    // file must still hash to the stored row_hash.
    // JSON as text, so the large number reaches the database unrounded.
    const rows: [string, string | null, string | null][] = [
      [
        'wrk02.first',
        '=SUM(A1:A2)',
        '{"note": "a, \\"quoted\\" value", "n": 12345678901234567890}',
      ],
      ['wrk02.second', null, null],
      ['wrk02.third', "line one\r\nline two, 'end'", '{"list": [1, 2.5, true, null]}'],
      ['wrk02.fourth', '-1', '{"é": "ü"}'],
      ['wrk02.fifth', '@mention', '{}'],
    ];
    const times: string[] = [];
    for (const [action, reason, after] of rows) {
      const [written] = await owner<{ at: string }[]>`
        INSERT INTO admin_audit_log
          (actor_kind, action, target_type, target_id, reason, after, ip, user_agent, request_id)
        VALUES ('system', ${action}, 'wrk02_test', ${marker}, ${reason},
                ${after}::text::jsonb,
                '192.0.2.10', 'Test, "agent"', ${`req-${action}`})
        RETURNING to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`;
      times.push(written!.at);
    }
    span.first = times[0]!;
    span.last = times.at(-1)!;
    to = new Date(Date.now() + 1_000).toISOString();
  });
  afterAll(async () => {
    await owner`DELETE FROM admin_notifications WHERE admin_id = ${adminId}`;
    await owner`DELETE FROM admin_exports WHERE requested_by = ${adminId}`;
    // The audit rows stay: the log is append-only, as in every other test that writes it.
    await owner`DELETE FROM admin_users WHERE id = ${adminId}`;
    await Promise.all([owner.end(), worker.close(), s3.stop()]);
    await rm(dir, { recursive: true, force: true });
  });
  beforeEach(() => s3.objects.clear());

  for (const format of ['csv', 'jsonl'] as const) {
    test(`a ${format} export is built, stored, announced and re-verifies offline`, async () => {
      const id = await queue(format);
      const before = Date.now();
      await build();
      const row = await exportRow(id);
      expect(row).toMatchObject({
        status: 'ready',
        row_count: '5',
        storage_key: `audit/${id}.${format}`,
        error: null,
      });
      const object = stored(`audit/${id}.${format}`)!;
      expect(object.contentType).toBe(
        format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson',
      );
      expect(Number(row.bytes)).toBe(object.body.byteLength);
      // The file lives the configured 24 hours (admin.export_link_valid_hours) from now.
      const life = row.expires_at!.getTime() - before;
      expect(life).toBeGreaterThanOrEqual(24 * 3_600_000 - 1000);
      expect(life).toBeLessThanOrEqual(24 * 3_600_000 + 60_000);
      const [bell] = await owner<{ type: string; title: string }[]>`
        SELECT type, title FROM admin_notifications
         WHERE admin_id = ${adminId} AND dedupe_key = ${`export.ready:${id}`}`;
      expect(bell).toEqual({ type: 'export.ready', title: 'audit_log' });

      const text = new TextDecoder().decode(object.body);
      if (format === 'csv') {
        // The formula guard on display cells; the large number kept exactly.
        expect(text).toContain(",'=SUM(A1:A2),");
        expect(text).toContain(",'-1,");
        expect(text).toContain('12345678901234567890');
      }
      const path = join(dir, `ok.${format}`);
      await writeFile(path, object.body);
      const verified = await runVerifier(path);
      expect(verified.err).toBe('');
      expect(verified.code).toBe(0);
      expect(verified.out).toContain('5 rows, 0 failures');

      // A changed display field, and a changed hashed field, are both caught.
      const shown = join(dir, `shown.${format}`);
      await writeFile(shown, text.replace('req-wrk02.second', 'req-wrk02.forged'));
      expect((await runVerifier(shown)).code).toBe(1);
      const hashed = join(dir, `hashed.${format}`);
      await writeFile(hashed, text.replaceAll('wrk02.fourth', 'wrk02.forged'));
      const forged = await runVerifier(hashed);
      expect(forged.code).toBe(1);
      expect(forged.err).toContain('row_hash does not match');
    });
  }

  test('an export of the whole range re-verifies, chain links included', async () => {
    // No filters, over exactly the span of this file's rows: whatever else was written in that
    // span is in the file too, and the chain must link through it.
    // The range is read to the millisecond (`to` inclusive): the end is the last row's time
    // rounded up to the next millisecond, or a row later in its millisecond would be left out.
    const to = new Date(new Date(span.last).getTime() + 1).toISOString();
    const id = await queue('jsonl', { from: span.first, to });
    await build({ batchRows: 1000 });
    const row = await exportRow(id);
    expect(row.status).toBe('ready');
    const body = stored(row.storage_key!)!.body;
    const actions = new TextDecoder()
      .decode(body)
      .split('\n')
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as { action: string }).action)
      .filter((action) => action.startsWith('wrk02.'));
    expect(actions).toEqual([
      'wrk02.first',
      'wrk02.second',
      'wrk02.third',
      'wrk02.fourth',
      'wrk02.fifth',
    ]);
    const path = join(dir, 'all.jsonl');
    await writeFile(path, body);
    const verified = await runVerifier(path);
    expect(verified.err).toBe('');
    expect(verified.code).toBe(0);
  });

  test('an empty range gives a file with the header only', async () => {
    const id = await queue('csv', { target_id: `${marker}-none` });
    await build();
    const row = await exportRow(id);
    expect(row).toMatchObject({ status: 'ready', row_count: '0' });
    const text = new TextDecoder().decode(stored(row.storage_key!)!.body);
    expect(text.split('\r\n')).toEqual([expect.stringMatching(/^chain_seq,id,/), '']);
  });

  test('onlyIds claims only those rows; without it the oldest claimable row goes (P-1460)', async () => {
    const older = await queue('csv');
    const newer = await queue('csv');
    const now = new Date();
    expect((await claimExport(worker, now, [newer]))?.id).toBe(newer);
    // The default is the job's: the oldest claimable row of the whole table. `older` dates from
    // -infinity, before any row another suite can leave.
    await owner`UPDATE admin_exports SET created_at = '-infinity' WHERE id = ${older}`;
    expect((await claimExport(worker, now))?.id).toBe(older);
    await owner`DELETE FROM admin_exports WHERE id IN (${older}, ${newer})`;
  });

  test('the lease: a stale building row is claimed again, a live one is not', async () => {
    const now = new Date();
    const live = await queue('csv', undefined, {
      status: 'building',
      claimedAt: new Date(now.getTime() - EXPORT_LEASE_MS + 60_000),
    });
    const stale = await queue('csv', undefined, {
      status: 'building',
      claimedAt: new Date(now.getTime() - EXPORT_LEASE_MS - 60_000),
    });
    const claim = await claimExport(worker, now, [live, stale]);
    expect(claim?.id).toBe(stale);
    expect((await exportRow(stale)).claimed_at?.getTime()).toBe(now.getTime());
    expect((await exportRow(live)).status).toBe('building');
    // Nothing else of ours is claimable now.
    expect(await claimExport(worker, now, [live, stale])).toBeNull();
    await owner`DELETE FROM admin_exports WHERE id IN (${live}, ${stale})`;
  });

  test('a claim taken over by another worker is not finished by the first', async () => {
    const id = await queue('csv');
    // The first worker claims, then stalls past the lease while uploading; a second worker
    // claims the row again meanwhile (a new claimed_at).
    const base = storage();
    if (!base.ok) throw new Error('unreachable');
    await build({
      storage: () => ({
        ok: true,
        target: {
          ...base.target,
          fetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            await owner`UPDATE admin_exports SET claimed_at = now() + interval '1 second'
                         WHERE id = ${id}`;
            return fetch(input, init);
          }) as typeof fetch,
        },
      }),
    });
    const row = await exportRow(id);
    expect(row.status).toBe('building');
    expect(row.storage_key).toBeNull();
    await owner`DELETE FROM admin_exports WHERE id = ${id}`;
  });

  test('a worker that fails after a takeover leaves the new claim and its file alone', async () => {
    const id = await queue('csv');
    const key = `audit/${id}.csv`;
    const base = storage();
    if (!base.ok) throw new Error('unreachable');
    // The PUT fails after a second worker has taken the export over and stored its own file.
    await build({
      storage: () => ({
        ok: true,
        target: {
          ...base.target,
          fetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            if (init?.method !== 'PUT') return fetch(input, init);
            await owner`UPDATE admin_exports SET claimed_at = now() + interval '1 second'
                         WHERE id = ${id}`;
            s3.seed('exports', key, new TextEncoder().encode('new claim'), 'text/csv');
            return new Response('<Error><Code>InternalError</Code></Error>', { status: 500 });
          }) as typeof fetch,
        },
      }),
    });
    expect(await exportRow(id)).toMatchObject({ status: 'building', error: null });
    expect(stored(key)).toBeDefined();
    await owner`DELETE FROM admin_exports WHERE id = ${id}`;
  });

  test('a failed upload of its own claim fails the export and removes any stored file', async () => {
    const id = await queue('csv');
    const key = `audit/${id}.csv`;
    const base = storage();
    if (!base.ok) throw new Error('unreachable');
    await build({
      storage: () => ({
        ok: true,
        target: {
          ...base.target,
          fetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            if (init?.method !== 'PUT') return fetch(input, init);
            // Stored, but the answer is lost: the job sees a failure.
            s3.seed('exports', key, new TextEncoder().encode('partial'), 'text/csv');
            return new Response('<Error><Code>InternalError</Code></Error>', { status: 500 });
          }) as typeof fetch,
        },
      }),
    });
    expect((await exportRow(id)).status).toBe('failed');
    expect(stored(key)).toBeUndefined();
  });

  test('without storage settings the export fails with a reason', async () => {
    const id = await queue('csv');
    await build({ storage: () => ({ ok: false, missing: ['R2_ACCESS_KEY_ID'] }) });
    expect(await exportRow(id)).toMatchObject({
      status: 'failed',
      error: 'storage_not_configured',
    });
  });

  test('a matrix export is built from the live roles and permissions (GAP-MOD01-42)', async () => {
    const id = await queueKind('A05', 'role_matrix');
    await build();
    const row = await exportRow(id);
    expect(row).toMatchObject({ status: 'ready', storage_key: `roles/${id}.csv`, error: null });
    const object = stored(`roles/${id}.csv`)!;
    expect(object.contentType).toBe('text/csv; charset=utf-8');
    expect(Number(row.bytes)).toBe(object.body.byteLength);
    // The file is the matrix as the tables hold it now, one row per permission.
    const expected = matrixCsv(await readMatrix(worker));
    expect(new TextDecoder().decode(object.body)).toBe(expected.text);
    const [count] = await owner<{ n: string }[]>`SELECT count(*)::text AS n FROM admin_permissions`;
    expect(row.row_count).toBe(count!.n);
    expect(expected.text).toMatch(/^domain,permission,/);
    // Retired roles are left out, as on the page.
    const retired = await owner<{ name: string }[]>`
      SELECT name FROM admin_roles WHERE archived_at IS NOT NULL`;
    const header = expected.text.split('\r\n')[0]!;
    for (const { name } of retired) expect(header.split(',')).not.toContain(name);
    const [bell] = await owner<{ title: string }[]>`
      SELECT title FROM admin_notifications WHERE dedupe_key = ${`export.ready:${id}`}`;
    expect(bell?.title).toBe('role_matrix');
  });

  test('a kind the job does not know fails, and is never built as an audit export', async () => {
    // A09 `members` is the member export's plan now (MOD-05-API-02); A12 has none.
    const unknown = await queueKind('A12', 'members');
    const matrixJsonl = await queueKind('A05', 'role_matrix', 'jsonl');
    await build();
    await build();
    for (const [id, error] of [
      [unknown, 'invalid_request:kind'],
      [matrixJsonl, 'invalid_request:format'],
    ] as const) {
      expect(await exportRow(id)).toMatchObject({ status: 'failed', error, storage_key: null });
    }
    expect(s3.objects.size).toBe(0);
  });

  test('a stored request that does not parse fails instead of building', async () => {
    const id = await queue('csv', { from: 'not a date' });
    await build();
    expect(await exportRow(id)).toMatchObject({ status: 'failed', error: 'invalid_request:range' });
  });

  test('purge deletes expired files and marks them expired; live files stay', async () => {
    const expired = await queue('csv');
    await build();
    const live = await queue('jsonl');
    await build();
    const expiredKey = (await exportRow(expired)).storage_key!;
    const liveKey = (await exportRow(live)).storage_key!;
    expect(stored(expiredKey)).toBeDefined();
    await owner`UPDATE admin_exports SET expires_at = now() - interval '1 minute' WHERE id = ${expired}`;
    const purge = createExportsAdminPurge({ storage, appEnv: 'test' });
    await purge.handle({}, { database: worker, logger: recordingLogger() });
    expect(stored(expiredKey)).toBeUndefined();
    expect(await exportRow(expired)).toMatchObject({ status: 'expired', storage_key: null });
    expect(stored(liveKey)).toBeDefined();
    expect((await exportRow(live)).status).toBe('ready');
    // A second run changes nothing.
    await purge.handle({}, { database: worker, logger: recordingLogger() });
    expect(stored(liveKey)).toBeDefined();
  });

  test('purge without storage settings is skipped in local and fails elsewhere', async () => {
    const none = (): ExportStorage => ({ ok: false, missing: ['R2_ACCESS_KEY_ID'] });
    const logger = recordingLogger();
    // P-1336: skipped, so no rule is counted.
    expect(
      await createExportsAdminPurge({ storage: none, appEnv: 'local' }).handle(
        {},
        { database: worker, logger },
      ),
    ).toEqual({ rows_affected: {} });
    expect(logger.lines.map((line) => line.message)).toContain(
      'exports.admin.purge skipped: not configured',
    );
    await expect(
      createExportsAdminPurge({ storage: none, appEnv: 'staging' }).handle(
        {},
        { database: worker, logger },
      ),
    ).rejects.toThrow('R2_ACCESS_KEY_ID');
  });
});
