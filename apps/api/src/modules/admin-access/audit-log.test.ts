import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import { acquireSharedTablesLock } from '@1minitman/db/test-support';
import {
  adminAuditChainRuns,
  adminAuditLog,
  adminExports,
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import { hashPassword } from '../../platform/passwords';
import { testAppDeps } from '../../platform/observability/test-support';
import {
  createAuditLog,
  oneYearAfter,
  queryMaxDays,
  rowChain,
  type AuditChainRunRow,
  type AuditLogRepository,
} from './application/audit-log';
import { likePrefix } from './infrastructure/audit-repository';
import { adminCookieName, createAdminAccess } from './index';

// The audit log (MOD-01-API-10, rules 39 and 40, [ADM A07]; parameters TRX-117).

const DAY_MS = 86_400_000;

describe('audit log rules without a database (TRX-117)', () => {
  test('rule 39: the range cap is read from config, and an unusable value is a 503', () => {
    expect(queryMaxDays(31)).toBe(31);
    expect(queryMaxDays(1)).toBe(1);
    expect(queryMaxDays(366)).toBe(366);
    for (const bad of [undefined, null, '31', 0, -1, 367, 31.5, Number.NaN, {}]) {
      expect(() => queryMaxDays(bad)).toThrow(
        expect.objectContaining({ code: 'dependency_unavailable' }),
      );
    }
  });

  const run = (over: Partial<AuditChainRunRow>): AuditChainRunRow => ({
    id: '01900000-0000-7000-8000-000000000001',
    startedAt: new Date('2026-12-01T01:00:00Z'),
    finishedAt: new Date('2026-12-01T01:05:00Z'),
    rangeFrom: new Date('2026-11-01T00:00:00Z'),
    rangeTo: new Date('2026-12-01T00:00:00Z'),
    rowsChecked: 10,
    result: 'ok',
    firstBadChainSeq: null,
    firstBadCreatedAt: null,
    lastChainSeq: '10',
    breakCause: null,
    nullChainSeqRows: 0,
    runBy: null,
    incidentId: null,
    ...over,
  });

  test('the row chain status: verified up to the last chain_seq checked, broken from the first bad row, else unchecked', () => {
    expect(rowChain('5', null).status).toBe('unchecked');
    expect(rowChain(null, run({})).status).toBe('unchecked');
    expect(rowChain('5', run({}))).toEqual({
      status: 'verified',
      runId: '01900000-0000-7000-8000-000000000001',
      checkedAt: new Date('2026-12-01T01:05:00Z'),
    });
    // At the last chain_seq checked is verified; one past it was not reached.
    expect(rowChain('10', run({})).status).toBe('verified');
    expect(rowChain('11', run({})).status).toBe('unchecked');
    expect(rowChain('5', run({ lastChainSeq: null })).status).toBe('unchecked');
    // Compared as 64-bit integers: as JavaScript numbers 2^53 + 1 and 2^53 are equal.
    const broken = run({
      result: 'broken',
      breakCause: 'chain_mismatch',
      firstBadChainSeq: '9007199254740993',
      lastChainSeq: '9007199254740993',
    });
    expect(rowChain('9007199254740992', broken).status).toBe('verified');
    expect(rowChain('9007199254740993', broken).status).toBe('broken');
    expect(rowChain('9007199254740994', broken).status).toBe('broken');
    // A walk stopped half-way still checked the rows it reached.
    const failed = run({ result: 'failed', lastChainSeq: '7' });
    expect(rowChain('7', failed).status).toBe('verified');
    expect(rowChain('8', failed).status).toBe('unchecked');
    // Broken only by rows with no chain_seq: the walk itself found every row whole.
    const unplaced = run({ result: 'broken', breakCause: 'null_chain_seq', nullChainSeqRows: 1 });
    expect(rowChain('10', unplaced).status).toBe('verified');
    expect(rowChain('11', unplaced).status).toBe('unchecked');
    // The time a run covered plays no part.
    const elsewhere = run({
      rangeFrom: new Date('2020-01-01T00:00:00Z'),
      rangeTo: new Date('2020-01-02T00:00:00Z'),
    });
    expect(rowChain('5', elsewhere).status).toBe('verified');
  });

  test('an export covers at most one calendar year', () => {
    expect(oneYearAfter(new Date('2025-03-01T00:00:00Z'))).toEqual(
      new Date('2026-03-01T00:00:00Z'),
    );
    expect(oneYearAfter(new Date('2024-01-15T10:30:00Z'))).toEqual(
      new Date('2025-01-15T10:30:00Z'),
    );
  });

  test('the action prefix takes LIKE metacharacters literally', () => {
    expect(likePrefix('member.')).toBe('member.%');
    expect(likePrefix('a_b')).toBe('a\\_b%');
    expect(likePrefix('50%')).toBe('50\\%%');
    expect(likePrefix('x\\y')).toBe('x\\\\y%');
  });

  test('the config is read only for a well-formed range, and the cap bounds the span', async () => {
    let reads = 0;
    let listed = 0;
    const repository = {
      queryMaxDays: () => {
        reads += 1;
        return Promise.resolve(31);
      },
      list: () => {
        listed += 1;
        return Promise.resolve({
          items: [],
          next_cursor: null,
          prev_cursor: null,
          has_more: false,
        });
      },
    } as unknown as AuditLogRepository;
    const log = createAuditLog({ repository });
    const base = { limit: 50, sort: 'created_at:desc' };
    await expect(
      log.list({ ...base, from: '2026-12-02T00:00:00Z', to: '2026-12-01T00:00:00Z' }),
    ).rejects.toMatchObject({ code: 'validation' });
    // An empty range (equal ends) is refused too.
    await expect(
      log.list({ ...base, from: '2026-12-01T00:00:00Z', to: '2026-12-01T00:00:00Z' }),
    ).rejects.toMatchObject({ code: 'validation' });
    expect(reads).toBe(0);
    await expect(
      log.list({ ...base, from: '2026-11-01T00:00:00Z', to: '2026-12-02T00:00:00.001Z' }),
    ).rejects.toMatchObject({
      code: 'validation',
      details: { limit: 31, errors: [{ path: 'to', code: 'out_of_range' }] },
    });
    await log.list({ ...base, from: '2026-11-01T00:00:00Z', to: '2026-12-02T00:00:00Z' });
    expect(listed).toBe(1);
  });
});

describe('"Verify range now" without a database (TRX-181)', () => {
  const now = new Date('2026-12-11T12:00:00Z');
  const filed: unknown[] = [];
  const log = createAuditLog({
    repository: {
      queueChainRun: (_authority: unknown, range: unknown) => {
        filed.push(range);
        return Promise.resolve({ requestId: 'r' });
      },
    } as unknown as AuditLogRepository,
  });
  const authority = {
    caller: { ip: null, userAgent: null, requestId: null },
    adminId: 'a',
    sessionId: 's',
  } as never;

  test('at most 7 days, ordered, and `to` not in the future; only a good range is filed', async () => {
    const refused = async (from: string, to: string, limit?: number) =>
      expect(log.requestChainRun(authority, { from, to }, now)).rejects.toMatchObject({
        code: 'validation',
        details: {
          errors: [{ path: 'to', code: 'out_of_range' }],
          ...(limit === undefined ? {} : { limit }),
        },
      });
    await refused('2026-12-04T11:59:59.999Z', '2026-12-11T12:00:00Z', 7);
    await refused('2026-12-10T00:00:00Z', '2026-12-11T12:00:00.001Z');
    await refused('2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z');
    await refused('2026-12-10T00:00:00Z', '2026-12-09T00:00:00Z');
    expect(filed).toEqual([]);
    await log.requestChainRun(
      authority,
      { from: '2026-12-04T12:00:00Z', to: '2026-12-11T12:00:00Z' },
      now,
    );
    expect(filed).toEqual([
      { from: new Date('2026-12-04T12:00:00Z'), to: new Date('2026-12-11T12:00:00Z') },
    ]);
  });
});

const url = process.env.ADMIN_DATABASE_URL;
/** P-1042 (migration 0306): the admin API cannot write chain runs, so fixtures use the owner. */
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

describe.skipIf(!url || !ownerUrl)(
  'the audit log on PostgreSQL (MOD-01-API-10, rules 39 and 40)',
  () => {
    let database: Database;
    let owner: Database;
    let app: ReturnType<typeof createApp>;
    const run = crypto.randomUUID().slice(0, 8);
    /** Every row this file writes carries this target type, so filters isolate them. */
    const targetType = `t_audit_${run}`;
    const testRoleIds: string[] = [];
    const chainRunIds: string[] = [];
    let access: ReturnType<typeof createAdminAccess>;
    let ip = 0;
    const nextIp = () => `198.51.100.${++ip}`;

    /** An active admin with a confirmed factor, holding a custom role with these permissions. */
    let passwordHash = '';
    const makeAdmin = async (label: string, permissions: string[]) =>
      withAdminTx(database, async (tx) => {
        const [user] = await tx
          .insert(adminUsers)
          .values({
            email: `${label}.${run}@1minit.com`,
            fullName: 'Synthetic Audit Admin',
            displayName: `${label} ${run}`,
            status: 'active',
            passwordHash,
            passwordSetAt: new Date(),
          })
          .returning({ id: adminUsers.id });
        const [factor] = await tx
          .insert(adminMfaFactors)
          .values({
            adminId: user!.id,
            kind: 'totp',
            label: 'Phone',
            totpSecretEnc: new Uint8Array(48),
            confirmedAt: new Date(),
          })
          .returning({ id: adminMfaFactors.id });
        if (permissions.length > 0) {
          const [role] = await tx
            .insert(adminRoles)
            .values({
              key: `t_${label}_${run}`.replace(/[^a-z_]/g, (ch) =>
                /[0-9]/.test(ch) ? String.fromCharCode(97 + Number(ch)) : '_',
              ),
              name: 'Test audit',
              description: 'Synthetic role for audit tests',
            })
            .returning({ id: adminRoles.id });
          testRoleIds.push(role!.id);
          await tx
            .insert(adminRolePermissions)
            .values(permissions.map((permissionKey) => ({ roleId: role!.id, permissionKey })));
          await tx.insert(adminUserRoles).values({ adminId: user!.id, roleId: role!.id });
        }
        return { adminId: user!.id, factorId: factor!.id };
      });

    /** A session cookie; `fresh` false means no recent factor check (step-up needed). */
    const sessionOf = async (admin: { adminId: string; factorId: string }, fresh = true) => {
      const issued = await access.sessions.issue({
        adminId: admin.adminId,
        mfaFactorId: admin.factorId,
        idleMinutes: 30,
        verified: fresh,
      });
      return `${adminCookieName('local')}=${issued.token}`;
    };

    const send = (path: string, cookie: string, init: { body?: unknown; key?: string } = {}) =>
      app.request(`/admin/v1${path}`, {
        method: init.body === undefined ? 'GET' : 'POST',
        headers: {
          'cf-connecting-ip': nextIp(),
          cookie,
          ...(init.key ? { 'idempotency-key': init.key } : {}),
          ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
    const json = async <T>(res: Response) => (await res.json()) as T;

    type Item = {
      id: string;
      created_at: string;
      actor_kind: string;
      admin_id: string | null;
      admin_display_name: string | null;
      action: string;
      target_id: string | null;
      reason: string | null;
      approval_id: string | null;
      request_id: string | null;
    };
    type Page = { items: Item[]; next_cursor: string | null; has_more: boolean };

    let reader: { adminId: string; factorId: string };
    let readerCookie: string;
    const approvalId = crypto.randomUUID();
    const window = () => {
      const from = new Date(Date.now() - DAY_MS).toISOString();
      const to = new Date(Date.now() + 60_000).toISOString();
      return `from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
    };
    const list = async (query: string, cookie = readerCookie) =>
      send(`/audit?${window()}&target_type=${targetType}&${query}`, cookie);

    beforeAll(async () => {
      database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
      owner = createDatabase({ url: ownerUrl ?? '', surface: 'worker', appEnv: 'local', max: 1 });
      access = createAdminAccess({ appEnv: 'local', database });
      passwordHash = await hashPassword('a long synthetic passphrase');
      const base = testAppDeps();
      app = createApp({
        ...base,
        surfaces: {
          ...base.surfaces,
          idempotency: createMemoryIdempotencyStore(),
          auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
          adminAccess: { readMe: access.readMe, auditLog: access.auditLog },
        },
      });
      reader = await makeAdmin('aud_reader', ['audit.read']);
      readerCookie = await sessionOf(reader);
      // Six synthetic rows of one target type, one per filter, written as the API writes them.
      await withAdminTx(database, async (tx) =>
        tx.insert(adminAuditLog).values([
          {
            adminId: reader.adminId,
            action: 'member.ban',
            targetType,
            targetId: 'm-1',
            reason: 'Spam reports',
          },
          { adminId: reader.adminId, action: 'member.warn', targetType, targetId: 'm-2' },
          {
            adminId: reader.adminId,
            action: 'members.bulk',
            targetType,
            targetId: 'm-3',
            approvalId,
          },
          {
            adminId: reader.adminId,
            action: 'member_x.odd',
            targetType,
            targetId: 'm-4',
            requestId: `req-${run}`,
          },
          { actorKind: 'system', action: 'grant.expire', targetType, targetId: 'g-1' },
          { actorKind: 'member', action: 'consent.give', targetType, targetId: 'm-1' },
        ]),
      );
    });

    afterAll(async () => {
      if (chainRunIds.length > 0) {
        await owner.db
          .delete(adminAuditChainRuns)
          .where(inArray(adminAuditChainRuns.id, chainRunIds));
      }
      await owner.close();
      await withAdminTx(database, async (tx) => {
        if (testRoleIds.length > 0) {
          await tx.delete(adminUserRoles).where(inArray(adminUserRoles.roleId, testRoleIds));
          await tx
            .delete(adminRolePermissions)
            .where(inArray(adminRolePermissions.roleId, testRoleIds));
          await tx.delete(adminRoles).where(inArray(adminRoles.id, testRoleIds));
        }
      });
      // Audit rows and exports stay: the log cannot be deleted, and the rows name this run only.
      await database.close();
    });

    test('every read needs audit.read; the export needs audit.export', async () => {
      const plain = await sessionOf(await makeAdmin('aud_plain', []));
      for (const path of [
        `/audit?${window()}`,
        '/audit/chain-status',
        '/audit/2026-12-01T00:00:00Z/1',
      ]) {
        const denied = await send(path, plain);
        expect(denied.status).toBe(403);
        expect(await json(denied)).toMatchObject({
          reason: 'permission',
          permission: 'audit.read',
        });
      }
      const export_ = await send('/audit/exports', readerCookie, {
        key: crypto.randomUUID(),
        body: {
          from: '2026-11-01T00:00:00Z',
          to: '2026-12-01T00:00:00Z',
          format: 'csv',
          reason: 'Regulator request',
        },
      });
      expect(export_.status).toBe(403);
      expect(await json(export_)).toMatchObject({
        reason: 'permission',
        permission: 'audit.export',
      });
    });

    test('rule 39: the range is required, ordered and at most 31 days', async () => {
      expect((await send('/audit', readerCookie)).status).toBe(422);
      expect((await send('/audit?from=2026-11-01T00:00:00Z', readerCookie)).status).toBe(422);
      const reversed = await send(
        '/audit?from=2026-12-01T00:00:00Z&to=2026-11-01T00:00:00Z',
        readerCookie,
      );
      expect(reversed.status).toBe(422);
      expect(await json(reversed)).toMatchObject({
        errors: [{ path: 'to', code: 'out_of_range' }],
      });
      const wide = await send(
        '/audit?from=2026-11-01T00:00:00Z&to=2026-12-02T00:00:00.001Z',
        readerCookie,
      );
      expect(wide.status).toBe(422);
      expect(await json(wide)).toMatchObject({
        reason: 'validation',
        limit: 31,
        errors: [{ path: 'to', code: 'out_of_range' }],
      });
      expect(
        (await send('/audit?from=2026-11-01T00:00:00Z&to=2026-12-02T00:00:00Z', readerCookie))
          .status,
      ).toBe(200);
    });

    test('the filters: exact matches, the action prefix, has_reason and q', async () => {
      const actions = async (query: string) =>
        (await json<Page>(await list(query))).items.map((item) => item.action).sort();
      expect(await actions('')).toHaveLength(6);
      expect(await actions('action=member.')).toEqual(['member.ban', 'member.warn']);
      // `_` is literal: `member_` matches `member_x.odd` only, not `members.bulk`.
      expect(await actions('action=member_')).toEqual(['member_x.odd']);
      expect((await list('action=m')).status).toBe(422);
      expect(await actions(`admin_id=${reader.adminId}`)).toHaveLength(4);
      expect(await actions('actor_kind=system')).toEqual(['grant.expire']);
      expect(await actions('target_id=m-1')).toEqual(['consent.give', 'member.ban']);
      expect(await actions(`approval_id=${approvalId}`)).toEqual(['members.bulk']);
      expect(await actions('has_reason=true')).toEqual(['member.ban']);
      expect(await actions('has_reason=false')).toHaveLength(5);
      expect(await actions(`q=req-${run}`)).toEqual(['member_x.odd']);
      // `q` is a request id, never a target id.
      expect(await actions('q=m-1')).toEqual([]);
      expect(await actions('permission_key=audit.read')).toEqual([]);
    });

    test('the list: names the admin, newest first by default, pages and sorts both ways', async () => {
      const first = await json<Page>(await list('limit=25'));
      const ban = first.items.find((item) => item.action === 'member.ban')!;
      expect(ban).toMatchObject({
        admin_id: reader.adminId,
        admin_display_name: `aud_reader ${run}`,
        reason: 'Spam reports',
      });
      expect(
        first.items.find((item) => item.actor_kind === 'system')!.admin_display_name,
      ).toBeNull();
      // Microseconds survive, so a row can be fetched again by its time.
      expect(ban.created_at).toMatch(/\.\d{6}Z$/);
      const desc = first.items.map((item) => `${item.created_at}|${item.id.padStart(19, '0')}`);
      expect(desc).toEqual([...desc].sort().reverse());
      const asc = await json<Page>(await list('limit=25&sort=created_at:asc'));
      expect(asc.items.map((item) => item.id)).toEqual(
        first.items.map((item) => item.id).reverse(),
      );
      // Six rows fit the smallest page (25); the cursor itself is covered by the keyset tests.
      expect(first.has_more).toBe(false);
      expect(first.next_cursor).toBeNull();
    });

    test('one row: hashes as hex, the changes, and where it stands in the chain', async () => {
      const page = await json<Page>(await list('action=member.ban'));
      const item = page.items[0]!;
      const path = `/audit/${encodeURIComponent(item.created_at)}/${item.id}`;
      type Detail = Item & {
        chain_seq: string | null;
        prev_hash: string | null;
        row_hash: string | null;
        chain: { status: string; run_id: string | null; checked_at: string | null };
      };
      const detail = await json<Detail>(await send(path, readerCookie));
      expect(detail).toMatchObject({ id: item.id, action: 'member.ban', reason: 'Spam reports' });
      expect(detail.row_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(detail.chain_seq).toMatch(/^\d+$/);
      // "unchecked" is checked below, after a run of this file's own: the worker's chain tests
      // insert real nightly runs on the same database, which may already cover this row.

      // Runs start in the future so that they are the latest nightly runs whatever else is
      // running on this database; a manual run (`run_by` set) is never read for the status.
      const nightly = (
        result: 'ok' | 'broken' | 'failed',
        lastSeq: number | null,
        firstBad: number | null,
        inSeconds: number,
        runBy: string | null = null,
      ) =>
        owner.db.transaction(async (tx) => {
          const startedAt = new Date(Date.now() + 3_600_000 + inSeconds * 1000);
          const [inserted] = await tx
            .insert(adminAuditChainRuns)
            .values({
              startedAt,
              finishedAt: new Date(startedAt.getTime() + 500),
              // A range far from the row's time: the status is read by chain_seq alone.
              rangeFrom: new Date('2020-01-01T00:00:00Z'),
              rangeTo: new Date('2020-01-02T00:00:00Z'),
              rowsChecked: 6,
              result,
              firstBadChainSeq: firstBad,
              breakCause: result === 'broken' ? 'chain_mismatch' : null,
              lastChainSeq: lastSeq,
              runBy,
            })
            .returning({ id: adminAuditChainRuns.id });
          chainRunIds.push(inserted!.id);
          return inserted!.id;
        });
      const chainOf = async () => (await json<Detail>(await send(path, readerCookie))).chain;
      const seq = Number(detail.chain_seq);
      const ok = await nightly('ok', seq, null, 1);
      expect(await chainOf()).toMatchObject({ status: 'verified', run_id: ok });
      await nightly('ok', seq - 1, null, 2);
      expect(await chainOf()).toEqual({ status: 'unchecked', run_id: null, checked_at: null });
      const after = await nightly('broken', seq + 1, seq + 1, 3);
      expect(await chainOf()).toMatchObject({ status: 'verified', run_id: after });
      const broken = await nightly('broken', seq, seq, 4);
      expect(await chainOf()).toMatchObject({ status: 'broken', run_id: broken });
      // A later manual run that checked everything does not change it.
      await nightly('ok', seq + 100, null, 5, reader.adminId);
      expect(await chainOf()).toMatchObject({ status: 'broken', run_id: broken });
      expect(after).not.toBe(broken);
      // Gone again before the chain-status test, which reads the latest run by start time.
      await owner.db
        .delete(adminAuditChainRuns)
        .where(inArray(adminAuditChainRuns.id, chainRunIds));

      // Same time, an id no row has: the largest bigint.
      const missing = await send(
        `/audit/${encodeURIComponent(item.created_at)}/9223372036854775807`,
        readerCookie,
      );
      expect(missing.status).toBe(404);
      expect((await send('/audit/yesterday/1', readerCookie)).status).toBe(422);
      const pastInt8 = `/audit/${encodeURIComponent(item.created_at)}/9223372036854775808`;
      expect((await send(pastInt8, readerCookie)).status).toBe(422);
      // Not a number at all: a 422 naming the id, never a 500 (P-0220).
      for (const id of ['abc', '12a', '-1', '1e5', '99999999999999999999']) {
        const refused = await send(
          `/audit/${encodeURIComponent(item.created_at)}/${id}`,
          readerCookie,
        );
        expect(refused.status).toBe(422);
        expect(await json(refused)).toMatchObject({ reason: 'validation' });
      }
    });

    test('chain status: the latest run by start, a running one included', async () => {
      const [running] = await owner.db.transaction((tx) =>
        tx
          .insert(adminAuditChainRuns)
          .values({
            startedAt: new Date(Date.now() + 5000),
            rangeFrom: new Date(Date.now() - DAY_MS),
            rangeTo: new Date(Date.now()),
          })
          .returning({ id: adminAuditChainRuns.id }),
      );
      chainRunIds.push(running!.id);
      const status = await json<{ run: Record<string, unknown> | null }>(
        await send('/audit/chain-status', readerCookie),
      );
      expect(status.run).toMatchObject({
        id: running!.id,
        finished_at: null,
        result: null,
        rows_checked: null,
        last_chain_seq: null,
        break_cause: null,
        null_chain_seq_rows: null,
        run_by: null,
      });
    });

    test('chain status: a clean range check after a broken nightly run never takes its place (TRX-181)', async () => {
      const run = (over: Partial<typeof adminAuditChainRuns.$inferInsert>, inSeconds: number) =>
        owner.db.transaction(async (tx) => {
          const startedAt = new Date(Date.now() + 60_000 + inSeconds * 1000);
          const [inserted] = await tx
            .insert(adminAuditChainRuns)
            .values({
              startedAt,
              finishedAt: new Date(startedAt.getTime() + 500),
              rangeFrom: new Date(Date.now() - DAY_MS),
              rangeTo: new Date(Date.now()),
              rowsChecked: 6,
              result: 'ok',
              lastChainSeq: 6,
              ...over,
            })
            .returning({ id: adminAuditChainRuns.id });
          chainRunIds.push(inserted!.id);
          return inserted!.id;
        });
      const broken = await run(
        { result: 'broken', firstBadChainSeq: 3, breakCause: 'chain_mismatch' },
        1,
      );
      const status = async () =>
        json<{ run: { id: string; result: string } | null; range_run: { id: string } | null }>(
          await send('/audit/chain-status', readerCookie),
        );
      expect((await status()).run?.id).toBe(broken);
      const clean = await run({ runBy: reader.adminId }, 2);
      const after = await status();
      expect(after.run).toMatchObject({ id: broken, result: 'broken' });
      expect(after.range_run).toMatchObject({ id: clean, result: 'ok', run_by: reader.adminId });
      // A failed nightly run stays as well.
      const failed = await run({ result: 'failed', lastChainSeq: null, rowsChecked: null }, 3);
      await run({ runBy: reader.adminId }, 4);
      expect((await status()).run).toMatchObject({ id: failed, result: 'failed' });
      await owner.db
        .delete(adminAuditChainRuns)
        .where(inArray(adminAuditChainRuns.id, chainRunIds));
    });

    describe('the export request (rule 40)', () => {
      const body = (over: Record<string, unknown> = {}) => ({
        from: '2026-01-01T00:00:00Z',
        to: '2027-01-01T00:00:00Z',
        filters: { action: 'member.' },
        format: 'jsonl',
        reason: 'Regulator request',
        ...over,
      });

      test('needs step-up; queues one row with hashes always on; audited once; replays by key', async () => {
        const exporter = await makeAdmin('aud_exporter', ['audit.export']);
        const stale = await send('/audit/exports', await sessionOf(exporter, false), {
          key: crypto.randomUUID(),
          body: body(),
        });
        expect(stale.status).toBe(403);
        expect(await json(stale)).toMatchObject({
          reason: 'reauth_required',
          permission: 'audit.export',
        });

        const cookie = await sessionOf(exporter);
        const key = crypto.randomUUID();
        const created = await send('/audit/exports', cookie, { key, body: body() });
        expect(created.status).toBe(202);
        const queued = await json<{ id: string; status: string; filters: Record<string, unknown> }>(
          created,
        );
        expect(queued).toMatchObject({
          module: 'A07',
          kind: 'audit_log',
          format: 'jsonl',
          status: 'queued',
          expires_at: null,
          filters: {
            action: 'member.',
            from: '2026-01-01T00:00:00.000Z',
            to: '2027-01-01T00:00:00.000Z',
            include_hashes: true,
          },
        });
        const replay = await send('/audit/exports', cookie, { key, body: body() });
        expect((await json<{ id: string }>(replay)).id).toBe(queued.id);

        const rows = await database.db
          .select({
            requestedBy: adminExports.requestedBy,
            permissionKey: adminExports.permissionKey,
          })
          .from(adminExports)
          .where(eq(adminExports.id, queued.id));
        expect(rows).toEqual([{ requestedBy: exporter.adminId, permissionKey: 'audit.export' }]);
        const audited = await database.db
          .select({
            action: adminAuditLog.action,
            adminId: adminAuditLog.adminId,
            permissionKey: adminAuditLog.permissionKey,
            reason: adminAuditLog.reason,
            after: adminAuditLog.after,
          })
          .from(adminAuditLog)
          .where(
            and(
              eq(adminAuditLog.targetType, 'admin_export'),
              eq(adminAuditLog.targetId, queued.id),
            ),
          );
        expect(audited).toEqual([
          {
            action: 'audit.export',
            adminId: exporter.adminId,
            permissionKey: 'audit.export',
            reason: 'Regulator request',
            after: {
              format: 'jsonl',
              from: '2026-01-01T00:00:00.000Z',
              to: '2027-01-01T00:00:00.000Z',
              filters: ['action'],
            },
          },
        ]);
      });

      test('refused: over a year, a reversed range, another format, an unknown filter, no reason', async () => {
        const cookie = await sessionOf(await makeAdmin('aud_exporter_b', ['audit.export']));
        const refused = async (over: Record<string, unknown>) => {
          const res = await send('/audit/exports', cookie, {
            key: crypto.randomUUID(),
            body: body(over),
          });
          expect(res.status).toBe(422);
          return json<{ errors?: { path: string; code: string }[] }>(res);
        };
        expect((await refused({ to: '2027-01-01T00:00:00.001Z' })).errors).toEqual([
          expect.objectContaining({ path: 'to', code: 'out_of_range' }),
        ]);
        expect((await refused({ to: '2025-12-31T00:00:00Z' })).errors).toEqual([
          expect.objectContaining({ path: 'to', code: 'out_of_range' }),
        ]);
        await refused({ format: 'xlsx' });
        await refused({ filters: { include_hashes: false } });
        await refused({ filters: { action: 'm' } });
        await refused({ reason: 'no' });
      });

      test('matrix export (GAP-MOD01-42): step-up, one A05 row, role.matrix.export once, replays', async () => {
        const matrix = { format: 'csv', reason: 'Quarterly access review' };
        const plain = await sessionOf(await makeAdmin('aud_matrix_plain', ['roles.read']));
        const denied = await send('/matrix/exports', plain, {
          key: crypto.randomUUID(),
          body: matrix,
        });
        expect(denied.status).toBe(403);
        expect(await json(denied)).toMatchObject({
          reason: 'permission',
          permission: 'audit.export',
        });

        const exporter = await makeAdmin('aud_matrix', ['audit.export']);
        const stale = await send('/matrix/exports', await sessionOf(exporter, false), {
          key: crypto.randomUUID(),
          body: matrix,
        });
        expect(await json(stale)).toMatchObject({
          reason: 'reauth_required',
          permission: 'audit.export',
        });

        const cookie = await sessionOf(exporter);
        for (const over of [{ format: 'jsonl' }, { reason: 'no' }]) {
          const res = await send('/matrix/exports', cookie, {
            key: crypto.randomUUID(),
            body: { ...matrix, ...over },
          });
          expect(res.status).toBe(422);
        }
        const key = crypto.randomUUID();
        const created = await send('/matrix/exports', cookie, { key, body: matrix });
        expect(created.status).toBe(202);
        const queued = await json<{ id: string }>(created);
        expect(queued).toMatchObject({
          module: 'A05',
          kind: 'role_matrix',
          format: 'csv',
          status: 'queued',
          filters: {},
          expires_at: null,
        });
        const replay = await send('/matrix/exports', cookie, { key, body: matrix });
        expect((await json<{ id: string }>(replay)).id).toBe(queued.id);

        const rows = await database.db
          .select({
            requestedBy: adminExports.requestedBy,
            permissionKey: adminExports.permissionKey,
          })
          .from(adminExports)
          .where(eq(adminExports.id, queued.id));
        expect(rows).toEqual([{ requestedBy: exporter.adminId, permissionKey: 'audit.export' }]);
        const audited = await database.db
          .select({
            action: adminAuditLog.action,
            permissionKey: adminAuditLog.permissionKey,
            reason: adminAuditLog.reason,
            after: adminAuditLog.after,
          })
          .from(adminAuditLog)
          .where(
            and(
              eq(adminAuditLog.targetType, 'admin_export'),
              eq(adminAuditLog.targetId, queued.id),
            ),
          );
        expect(audited).toEqual([
          {
            action: 'role.matrix.export',
            permissionKey: 'audit.export',
            reason: 'Quarterly access review',
            after: { format: 'csv' },
          },
        ]);
      });
    });

    describe('"Verify range now" (GAP-MOD01-39, TRX-181)', () => {
      const JOB = 'audit.verify_chain';
      const requestIds: string[] = [];
      const range = () => ({
        from: new Date(Date.now() - 2 * DAY_MS).toISOString(),
        to: new Date(Date.now() - 60_000).toISOString(),
      });
      /** Pending requests of the job, so a leftover one cannot turn this file's 202 into a 409. */
      const clearPending = () =>
        database.db.execute(
          sql`DELETE FROM job_run_requests WHERE job_name = ${JOB} AND status = 'pending'`,
        );

      // The worker's run-request suite takes every pending request in the table, holding the shared
      // lock while it runs. These tests file theirs under the same lock and remove them before
      // letting go (MOD-00-QA-followup-shared-db-sweep).
      let releaseLock: (() => Promise<void>) | undefined;
      beforeAll(async () => {
        releaseLock = await acquireSharedTablesLock(url);
      }, 120_000);

      afterAll(async () => {
        try {
          if (requestIds.length > 0) {
            await database.db.execute(
              sql`DELETE FROM job_run_requests WHERE id IN (${sql.join(
                requestIds.map((id) => sql`${id}::uuid`),
                sql`, `,
              )})`,
            );
          }
          await clearPending();
        } finally {
          await releaseLock?.();
        }
      });

      test('migration 0040: the permission is granted to super_admin alone, with no reason, approval or step-up', async () => {
        const rows = (await database.db.execute(sql`
        SELECT p.is_sensitive, p.requires_reason, p.requires_approval, p.requires_reauth,
               array(SELECT r.key FROM admin_role_permissions rp
                       JOIN admin_roles r ON r.id = rp.role_id AND r.is_system
                      WHERE rp.permission_key = p.key ORDER BY r.key) AS roles,
               (SELECT run_now_allowed FROM worker_jobs WHERE name = ${JOB}) AS run_now
          FROM admin_permissions p WHERE p.key = ${JOB}`)) as unknown as Record<string, unknown>[];
        expect(rows).toEqual([
          {
            is_sensitive: false,
            requires_reason: false,
            requires_approval: false,
            requires_reauth: false,
            roles: ['super_admin'],
            run_now: true,
          },
        ]);
      });

      test('needs audit.verify_chain; files one request with the range; audited once; one waits at a time', async () => {
        await clearPending();
        const reader2 = await sessionOf(await makeAdmin('aud_vr_reader', ['audit.read']));
        const refused = await send('/audit/chain-runs', reader2, {
          key: crypto.randomUUID(),
          body: range(),
        });
        expect(refused.status).toBe(403);
        expect(await json(refused)).toMatchObject({ permission: JOB });

        const checker = await makeAdmin('aud_vr', [JOB]);
        // Not a step-up permission: a session with no recent factor check is enough.
        const cookie = await sessionOf(checker, false);
        const asked = range();
        const key = crypto.randomUUID();
        const res = await send('/audit/chain-runs', cookie, { key, body: asked });
        expect(res.status).toBe(202);
        const { request_id: requestId } = await json<{ request_id: string }>(res);
        requestIds.push(requestId);
        const replay = await send('/audit/chain-runs', cookie, { key, body: asked });
        expect(replay.status).toBe(202);
        expect(await json(replay)).toEqual({ request_id: requestId });

        const rows = (await database.db.execute(sql`
        SELECT job_name, kind, status, requested_by, params FROM job_run_requests
         WHERE id = ${requestId}::uuid`)) as unknown as Record<string, unknown>[];
        expect(rows).toEqual([
          {
            job_name: JOB,
            kind: 'run',
            status: 'pending',
            requested_by: checker.adminId,
            params: { from: asked.from, to: asked.to },
          },
        ]);
        const audited = await database.db
          .select({ action: adminAuditLog.action, permissionKey: adminAuditLog.permissionKey })
          .from(adminAuditLog)
          .where(
            and(
              eq(adminAuditLog.targetType, 'job_run_requests'),
              eq(adminAuditLog.targetId, requestId),
            ),
          );
        expect(audited).toEqual([{ action: 'audit.chain.verify_request', permissionKey: JOB }]);

        const second = await send('/audit/chain-runs', cookie, {
          key: crypto.randomUUID(),
          body: range(),
        });
        expect(second.status).toBe(409);
        expect(await json(second)).toMatchObject({ reason: 'duplicate' });
        await clearPending();
      });

      test('refused: over 7 days, `to` in the future, a reversed range, a malformed time', async () => {
        await clearPending();
        const cookie = await sessionOf(await makeAdmin('aud_vr_b', [JOB]));
        const refused = async (body: Record<string, unknown>) => {
          const res = await send('/audit/chain-runs', cookie, { key: crypto.randomUUID(), body });
          expect(res.status).toBe(422);
          return json<{ errors?: { path: string; code: string }[]; limit?: number }>(res);
        };
        const to = new Date(Date.now() - 60_000);
        const over = await refused({
          from: new Date(to.getTime() - 7 * DAY_MS - 1).toISOString(),
          to: to.toISOString(),
        });
        expect(over).toMatchObject({ limit: 7, errors: [{ path: 'to', code: 'out_of_range' }] });
        await refused({
          from: new Date(Date.now() - DAY_MS).toISOString(),
          to: new Date(Date.now() + 3_600_000).toISOString(),
        });
        await refused({
          from: to.toISOString(),
          to: new Date(to.getTime() - DAY_MS).toISOString(),
        });
        await refused({ ...range(), from: 'yesterday' });
        const pending = (await database.db.execute(
          sql`SELECT id FROM job_run_requests WHERE job_name = ${JOB} AND status = 'pending'`,
        )) as unknown as unknown[];
        expect(pending).toEqual([]);
      });
    });
  },
);
