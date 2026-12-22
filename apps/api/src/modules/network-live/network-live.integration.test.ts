import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import {
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { createRequestMetrics } from '../../platform/observability/request-metrics';
import { testAppDeps } from '../../platform/observability/test-support';
import { adminChannel, NETWORK_SAMPLES_CHANNEL } from '../../platform/realtime/channels';
import { createMemoryRelay, type Relay } from '../../platform/realtime/relay';
import type { AdminStreamFilter } from '../../platform/realtime/sse-hub';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { createLiveSamplePublisher, createNetworkStream } from './index';

// MOD-17-API-03b on the app (P-0845, TRX-619): a request sampled by the metrics reaches an open Live
// stream through the relay (in memory here; Redis in the API, ADR-0019), filtered on the server;
// nothing is published while no stream is open; `network.read` is needed; a relay that cannot
// subscribe is a 503. Plan §4.1, §4.2, rules 1, 10 and 11, each named in a test title.

const adminUrl = process.env.ADMIN_DATABASE_URL;
const ready = Boolean(adminUrl);
const quiet = { info() {}, warn() {}, error() {}, debug() {} } as never;

describe.skipIf(!ready)('the Live stream on PostgreSQL sessions (MOD-17-API-03b)', () => {
  let database: Database;
  let access: AdminAccess;
  const run = String(100_000 + Math.floor(Math.random() * 899_999));
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];

  interface Who {
    cookie: string;
    adminId: string;
    sessionId: string;
    roleId: string;
  }
  let reader: Who;
  let outsider: Who;

  const role = async (name: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({
          key: `t_${name}_${letters}`,
          name: `Test ${name}`,
          description: 'Live stream test',
        })
        .returning({ id: adminRoles.id });
      for (const permissionKey of permissions) {
        await tx.insert(adminRolePermissions).values({ roleId: row?.id ?? '', permissionKey });
      }
      return row?.id ?? '';
    });
    roleIds.push(id);
    return id;
  };

  const makeAdmin = async (label: string, roleId: string): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `live.${label}.${run}@1minit.com`,
          fullName: 'Synthetic Network Admin',
          displayName: label,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      const id = user?.id ?? '';
      await tx.insert(adminUserRoles).values({ adminId: id, roleId, scopeKind: 'global' });
      await tx.insert(adminMfaFactors).values({
        adminId: id,
        kind: 'totp',
        label: 'test',
        totpSecretEnc: new Uint8Array([1]),
        confirmedAt: new Date(),
      });
      return id;
    });
    const [factor] = await database.db
      .select({ id: adminMfaFactors.id })
      .from(adminMfaFactors)
      .where(eq(adminMfaFactors.adminId, adminId));
    const issued = await access.sessions.issue({
      adminId,
      mfaFactorId: factor?.id ?? '',
      idleMinutes: 30,
    });
    admins.push(adminId);
    await withAdminTx(database, (tx) =>
      tx.execute(sql`UPDATE admin_sessions SET reauth_at = now(), ip = '203.0.113.9'::inet
                      WHERE id = ${issued.sessionId}::uuid`),
    );
    const cookie =
      sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0] ?? '';
    return { cookie, adminId, sessionId: issued.sessionId, roleId };
  };

  /** The app with this relay, and a metrics recorder whose samples go through the publisher. */
  const appWith = (relay: Relay, heartbeatMs = 50, filter?: AdminStreamFilter) => {
    const publisher = createLiveSamplePublisher({
      relay,
      watchers: () => Promise.resolve(relay.channels().includes(NETWORK_SAMPLES_CHANNEL) ? 1 : 0),
      logger: quiet,
      checkMs: 0,
    });
    const metrics = createRequestMetrics({ random: () => 0, onSample: publisher.offer });
    const live = createNetworkStream({
      relay,
      access: filter ?? access.streamFilter,
      logger: quiet,
      heartbeatMs,
    });
    const base = testAppDeps();
    const app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe },
        networkLive: live,
      },
    });
    return { app, metrics, publisher, relay, live };
  };
  const open = (app: ReturnType<typeof appWith>['app'], query: string, who: Who = reader) =>
    app.request(`/admin/v1/network/stream${query}`, {
      headers: { cookie: who.cookie, 'cf-connecting-ip': '203.0.113.9' },
    });
  const observation = (status: number, platform: string) => ({
    at: Date.now(),
    requestId: `req-${run}-${status}-${platform}`,
    routeKey: `/v1/test/p0845/${run}`,
    method: 'GET' as const,
    status,
    latencyMs: 17,
    platform,
    country: 'NG',
    bytesIn: 0,
    bytesOut: 10,
    ipPrefix: '192.0.2.0/24',
    appVersion: '1.0.0',
    errorCode: null,
    userAgentFamily: 'okhttp',
  });
  /** Reads the stream until `want` network.sample events arrived or `ms` passed. */
  const events = async (res: Response, want: number, ms = 2_000) => {
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const deadline = Date.now() + ms;
    const found = (): unknown[] =>
      [...text.matchAll(/^data: (.*)$/gm)].map((m): unknown => JSON.parse(m[1]!));
    while (found().length < want && Date.now() < deadline) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((resolve) =>
          setTimeout(
            () => resolve({ done: true, value: undefined }),
            Math.max(0, deadline - Date.now()),
          ),
        ),
      ]);
      if (chunk.done) break;
      text += decoder.decode(chunk.value);
    }
    await reader.cancel();
    return { text, found: found() };
  };

  beforeAll(async () => {
    database = createDatabase({ url: adminUrl ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    reader = await makeAdmin('reader', await role('reader', ['network.read']));
    outsider = await makeAdmin('outsider', await role('outsider', ['security.incidents']));
  });

  afterAll(async () => {
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, admins));
          await tx
            .delete(adminRolePermissions)
            .where(inArray(adminRolePermissions.roleId, roleIds));
          await tx.delete(adminRoles).where(inArray(adminRoles.id, roleIds));
          await tx
            .update(adminSessions)
            .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
            .where(and(inArray(adminSessions.adminId, admins), isNull(adminSessions.revokedAt)));
        }),
      adminUrl,
    );
    await database.close();
  });

  test('rule 11 and §4.2: an open stream gets each sampled request as it is taken, filtered on the server, labelled sampled, prefix only', async () => {
    const live = appWith(createMemoryRelay(quiet));
    const res = await open(live.app, '?status_class=5&platform=ios');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reading = events(res, 1);
    // Let the stream join the channel. The first sample after that asks whether anyone watches (the
    // answer applies from the next sample); then one match and two filtered out.
    await new Promise((resolve) => setTimeout(resolve, 20));
    live.metrics.record(observation(200, 'android'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    live.metrics.record(observation(200, 'ios'));
    live.metrics.record(observation(503, 'android'));
    live.metrics.record(observation(503, 'ios'));
    const { found } = await reading;
    expect(found).toHaveLength(1);
    expect(found[0]).toEqual({
      type: 'network.sample',
      at: expect.any(String),
      data: expect.objectContaining({
        sampled: true,
        status: 503,
        platform: 'ios',
        ip_prefix: '192.0.2.0/24',
      }),
    });
    expect(JSON.stringify(found)).not.toContain(`req-${run}`);
    expect(JSON.stringify(found)).not.toContain('okhttp');
  });

  test('§4.2: with no stream open nothing is published, and the samples still reach the flusher', async () => {
    const relay = createMemoryRelay(quiet);
    const published: string[] = [];
    const counting: Relay = {
      ...relay,
      publish: (channel, text) => {
        published.push(channel);
        return relay.publish(channel, text);
      },
    };
    const live = appWith(counting);
    live.metrics.record(observation(503, 'ios'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    live.metrics.record(observation(503, 'ios'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(published).toEqual([]);
    expect(live.metrics.drain(Number.POSITIVE_INFINITY).samples).toHaveLength(2);
  });

  test('a message that is not a sample is dropped, never sent; a shutdown ends every open stream on the instance', async () => {
    const setup = appWith(createMemoryRelay(quiet));
    const res = await open(setup.app, '');
    expect(res.status).toBe(200);
    expect(setup.live.streamCount()).toBe(1);
    const reading = events(res, 1, 300);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await setup.relay.publish(NETWORK_SAMPLES_CHANNEL, '{"not":"a sample"}');
    await setup.relay.publish(NETWORK_SAMPLES_CHANNEL, 'not json');
    expect((await reading).found).toEqual([]);
    setup.live.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(setup.live.streamCount()).toBe(0);
  });

  /** Whether the stream's body ends within `ms`. */
  const endsWithin = async (res: Response, ms: number) => {
    const body = res.body!.getReader();
    const deadline = Date.now() + ms;
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) {
        await body.cancel();
        return false;
      }
      const chunk = await Promise.race([
        body.read(),
        new Promise<'late'>((resolve) => setTimeout(() => resolve('late'), left)),
      ]);
      if (chunk === 'late') {
        await body.cancel();
        return false;
      }
      if (chunk.done) return true;
    }
  };

  test('rule 1 (#831 review): a session.revoked for this tab’s own session ends the stream, as in the admin hub', async () => {
    const who = await makeAdmin('revoked', await role('revoked', ['network.read']));
    // A heartbeat far off, so only the revoke can end the stream within the wait.
    const setup = appWith(createMemoryRelay(quiet), 60_000);
    const res = await open(setup.app, '', who);
    expect(res.status).toBe(200);
    const ending = endsWithin(res, 2_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await withAdminTx(database, (tx) =>
      tx.execute(sql`UPDATE admin_sessions SET revoked_at = now(), revoke_reason = 'test_cleanup'
                      WHERE id = ${who.sessionId}::uuid`),
    );
    await setup.relay.publish(
      adminChannel(who.adminId),
      JSON.stringify({
        type: 'session.revoked',
        data: {},
        permission: null,
        at: new Date().toISOString(),
      }),
    );
    expect(await ending).toBe(true);
    expect(setup.live.streamCount()).toBe(0);
  });

  test('rule 1 (#831 review): network.read is asked again on every heartbeat; once it is removed the stream ends', async () => {
    const who = await makeAdmin('losing', await role('losing', ['network.read']));
    const setup = appWith(createMemoryRelay(quiet));
    const res = await open(setup.app, '', who);
    expect(res.status).toBe(200);
    // Held while it may: a few heartbeats pass with the stream open.
    expect(await endsWithin(await open(setup.app, '', who), 200)).toBe(false);
    const ending = endsWithin(res, 2_000);
    await withAdminTx(database, (tx) =>
      tx.execute(sql`DELETE FROM admin_role_permissions WHERE role_id = ${who.roleId}::uuid`),
    );
    expect(await ending).toBe(true);
  });

  test('rule 1 (#831 review): when the access check itself fails, the stream ends (fail closed)', async () => {
    const failing: AdminStreamFilter = {
      canReceive: () => Promise.reject(new Error('database down')),
      isLast: () => false,
    };
    const setup = appWith(createMemoryRelay(quiet), 50, failing);
    const res = await open(setup.app, '');
    expect(res.status).toBe(200);
    expect(await endsWithin(res, 2_000)).toBe(true);
    expect(setup.live.streamCount()).toBe(0);
  });

  test('rule 1: the stream needs network.read; a relay that cannot subscribe is a 503, not an empty stream', async () => {
    const live = appWith(createMemoryRelay(quiet));
    expect((await open(live.app, '', outsider)).status).toBe(403);
    const broken = appWith({
      ...createMemoryRelay(quiet),
      join: () => Promise.reject(new Error('redis down')),
    });
    const res = await open(broken.app, '');
    expect(res.status).toBe(503);
  });
});
