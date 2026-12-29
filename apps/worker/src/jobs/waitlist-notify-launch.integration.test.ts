import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, WAITLIST_IDENTIFIER_COLUMN, type Database } from '@1minitman/db';
import { createFieldCipher, localMasterKeySource, type FieldCipher } from '@1minitman/storage';
import { sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { writeWaitlistCsv } from '../exports/waitlist-file';
import { databaseTestsReady, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { runLaunch, type LaunchRun } from './waitlist-notify-launch';

// `waitlist.notify_launch` and the A29 export on PostgreSQL (MOD-15-API-08b, P-0645; TRX-428;
// api-coordinator 16 Dec 2026). A run sends only under an executed `waitlist.launch_notify`
// approval for its own city: a missing, pending, mismatched or other-action approval sends
// nothing and logs an error. Approved: each confirmed entry of the city gets W02 once, sealed for
// the outbox, and becomes `notified`; a rerun sends nothing more. The export opens an address only
// for an opted-in entry that is confirmed, invited or notified. Everything added is removed after.

type Row = Record<string, unknown>;

describe.skipIf(!databaseTestsReady)('waitlist.notify_launch and the waitlist export', () => {
  let database: Database;
  const cipher: FieldCipher = createFieldCipher(
    localMasterKeySource(new Uint8Array(randomBytes(32))),
  );
  const run = crypto.randomUUID().slice(0, 8);
  const country = `X${'ABCDEFGHIJKLMNOPQRSTUVWXYZ'[Math.floor(Math.random() * 26)]}`;
  const city = { live: 0, other: 0, paused: 0, quiet: 0 };
  const admins: string[] = [];
  const approvals: string[] = [];
  const rows = async (query: ReturnType<typeof sql>) =>
    (await database.db.execute(query)) as unknown as Row[];
  const address = (n: number) => `launch.${run}.${n}@example.test`;

  const entry = async (
    n: number,
    options: { city?: number; status?: string; optIn?: boolean } = {},
  ) => {
    const [made] = await rows(sql`SELECT uuid_v7()::text AS id`);
    const id = made!.id as string;
    const sealed = await cipher.encrypt(
      WAITLIST_IDENTIFIER_COLUMN,
      id,
      new TextEncoder().encode(address(n)),
    );
    const status = options.status ?? 'confirmed';
    await database.db.execute(sql`
      INSERT INTO waitlist_entries
        (id, channel, identifier_hash, identifier_enc, city_id, country, status, marketing_opt_in,
         consented_at, confirmed_at, invited_at, notified_at, locale)
      VALUES (${id}::uuid, 'email', ${Buffer.alloc(32, n)}, ${Buffer.from(sealed)},
              ${options.city ?? city.live}, ${country}, ${status}, ${options.optIn ?? false}, now(),
              ${status === 'pending' ? null : sql`now()`},
              ${status === 'invited' ? sql`now()` : null},
              ${status === 'notified' ? sql`now()` : null}, 'en')`);
    return id;
  };
  const approval = async (status: string, target: number, action = 'waitlist.launch_notify') => {
    const decided = status !== 'pending';
    const [made] = await rows(sql`
      INSERT INTO admin_approvals
        (permission_key, action, target_type, target_id, reason, requested_by, status, decided_by,
         decided_at, executed_at)
      VALUES ('notifications.broadcast', ${action}, 'cities', ${String(target)}, 'test launch',
              ${admins[0]}::uuid, ${status}::approval_status_t,
              ${decided ? sql`${admins[1]}::uuid` : null}, ${decided ? sql`now()` : null},
              ${status === 'executed' ? sql`now()` : null})
      RETURNING id::text AS id`);
    approvals.push(made!.id as string);
    return made!.id as string;
  };
  const statusOf = async (id: string) =>
    (await rows(sql`SELECT status FROM waitlist_entries WHERE id = ${id}::uuid`))[0]?.status;
  const w02 = async () =>
    rows(sql`
      SELECT recipient_ref_id::text AS ref, recipient_kind AS kind, params, recipient_enc
        FROM notifications
       WHERE template_code = 'W02' AND recipient_ref_id IN
             (SELECT id FROM waitlist_entries WHERE country = ${country})
       ORDER BY recipient_ref_id`);

  beforeAll(async () => {
    database = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local', max: 2 });
    await database.db.execute(sql`
      INSERT INTO countries (iso2, name_key, dial_code)
      VALUES (${country}, ${`country.${country.toLowerCase()}`}, '+999') ON CONFLICT (iso2) DO NOTHING`);
    for (const key of ['live', 'other', 'paused', 'quiet'] as const) {
      const [made] = await rows(sql`
        INSERT INTO cities (country, name, ascii_name, centroid, timezone, market_status)
        VALUES (${country}, ${`Launch ${key} ${run}`}, ${`launch-${key}-${run}`},
                'SRID=4326;POINT(0 0)'::geography, 'UTC', 'live')
        RETURNING id`);
      city[key] = made!.id as number;
    }
    for (const label of ['asker', 'decider']) {
      const [made] = await rows(sql`
        INSERT INTO admin_users (email, full_name, display_name, status)
        VALUES (${`${label}.${run}@1minit.com`}, 'Synthetic Launch Admin', ${label}, 'invited')
        RETURNING id::text AS id`);
      admins.push(made!.id as string);
    }
  });

  afterAll(async () => {
    await database.db.execute(sql`
      DELETE FROM notifications WHERE recipient_ref_id IN
        (SELECT id FROM waitlist_entries WHERE country = ${country})`);
    await database.db.execute(sql`DELETE FROM waitlist_entries WHERE country = ${country}`);
    await database.db.execute(sql`DELETE FROM cities WHERE country = ${country}`);
    await database.db.execute(sql`DELETE FROM countries WHERE iso2 = ${country}`);
    await database.db.execute(
      sql`DELETE FROM admin_approvals WHERE id = ANY(${`{${approvals.join(',')}}`}::uuid[])`,
    );
    await database.db.execute(
      sql`DELETE FROM admin_users WHERE id = ANY(${`{${admins.join(',')}}`}::uuid[])`,
    );
    await database.close();
  });

  test('refused without an executed approval for this city: nothing sent, an error logged', async () => {
    const target = await entry(1);
    const cases: Record<string, LaunchRun> = {
      missing: { city_id: city.live, approval_id: crypto.randomUUID() },
      pending: { city_id: city.live, approval_id: await approval('pending', city.live) },
      approved_not_executed: {
        city_id: city.live,
        approval_id: await approval('approved', city.live),
      },
      rejected: { city_id: city.live, approval_id: await approval('rejected', city.live) },
      other_city: { city_id: city.live, approval_id: await approval('executed', city.other) },
      other_action: {
        city_id: city.live,
        approval_id: await approval('executed', city.live, 'broadcast.schedule'),
      },
    };
    const outcomes: Record<string, unknown> = {};
    for (const [name, launch] of Object.entries(cases)) {
      const logger = recordingLogger();
      const result = await runLaunch(database, logger, { cipher: () => cipher }, launch);
      outcomes[name] = {
        sent: result.sent,
        refused: result.refused !== null,
        error: logger.lines.some((line) => line.level === 'error'),
      };
    }
    const refused = { sent: 0, refused: true, error: true };
    expect(outcomes).toEqual({
      missing: refused,
      pending: refused,
      approved_not_executed: refused,
      rejected: refused,
      other_city: refused,
      other_action: refused,
    });
    expect(await w02()).toEqual([]);
    expect(await statusOf(target)).toBe('confirmed');
  });

  test('an executed approval for a city taken off live before the run: nothing sent, an error logged', async () => {
    // The worker's own re-check (launchRefusal): the approval was right when it was decided, the
    // city is no longer live when the run starts, so only this check stands before W02.
    const target = await entry(40, { city: city.paused });
    const launch = { city_id: city.paused, approval_id: await approval('executed', city.paused) };
    await database.db.execute(
      sql`UPDATE cities SET market_status = 'beta' WHERE id = ${city.paused}`,
    );
    const logger = recordingLogger();
    const result = await runLaunch(database, logger, { cipher: () => cipher }, launch);
    expect(result).toEqual({ sent: 0, refused: 'the city is not live' });
    expect(logger.lines.some((line) => line.level === 'error')).toBe(true);
    expect(await w02()).toEqual([]);
    expect(await statusOf(target)).toBe('confirmed');
  });

  test('approved: each confirmed entry of the city gets W02 once and is notified; a rerun sends nothing', async () => {
    const a = await entry(10);
    const b = await entry(11);
    const pending = await entry(12, { status: 'pending' });
    const elsewhere = await entry(13, { city: city.other });
    const launch = { city_id: city.live, approval_id: await approval('executed', city.live) };
    const first = await runLaunch(
      database,
      recordingLogger(),
      { cipher: () => cipher, batch: 1 },
      launch,
    );
    // Entry 1 of the refusals test is confirmed in this city too.
    expect(first).toEqual({ sent: 3, refused: null });
    const sent = await w02();
    expect(sent.map((row) => row.ref).sort()).toEqual(
      [
        a,
        b,
        (
          await rows(
            sql`SELECT id::text AS id FROM waitlist_entries WHERE identifier_hash = ${Buffer.alloc(32, 1)} AND country = ${country}`,
          )
        )[0]!.id,
      ].sort(),
    );
    for (const row of sent) {
      expect(row.kind).toBe('waitlist');
      expect(row.params).toMatchObject({ city: `Launch live ${run}` });
      const opened = new TextDecoder().decode(
        await cipher.decrypt(
          'notifications.recipient_enc',
          row.ref as string,
          row.recipient_enc as Uint8Array,
        ),
      );
      expect(opened).toMatch(new RegExp(`^launch\\.${run}\\.\\d+@example\\.test$`));
    }
    expect([
      await statusOf(a),
      await statusOf(b),
      await statusOf(pending),
      await statusOf(elsewhere),
    ]).toEqual(['notified', 'notified', 'pending', 'confirmed']);
    const again = await runLaunch(database, recordingLogger(), { cipher: () => cipher }, launch);
    expect(again).toEqual({ sent: 0, refused: null });
    expect((await w02()).length).toBe(3);
  });

  test('without the field key an approved run fails and sends nothing', async () => {
    const launch = { city_id: city.other, approval_id: await approval('executed', city.other) };
    const error = await runLaunch(
      database,
      recordingLogger(),
      { cipher: () => null },
      launch,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((await w02()).length).toBe(3);
  });

  test('the export opens an address only for an opted-in entry that is confirmed, invited or notified', async () => {
    const ids = {
      optedConfirmed: await entry(30, { city: city.other, optIn: true }),
      optedInvited: await entry(31, { city: city.other, optIn: true, status: 'invited' }),
      optedPending: await entry(32, { city: city.other, optIn: true, status: 'pending' }),
      notOpted: await entry(33, { city: city.other }),
    };
    let text = '';
    const count = await writeWaitlistCsv(
      database,
      cipher,
      { city_id: city.other, country },
      (chunk) => {
        text += chunk;
      },
      2,
    );
    const lines = text.trimEnd().split('\r\n');
    expect(lines[0]).toBe(
      'entry_id,email,marketing_opt_in,status,city,country,campaign_code,src,created_at,confirmed_at,invited_at,notified_at',
    );
    const emailOf: Record<string, string | undefined> = Object.fromEntries(
      lines.slice(1).map((line) => {
        const [id, email] = line.split(',');
        return [id, email];
      }),
    );
    expect(count).toBe(lines.length - 1);
    expect({
      optedConfirmed: emailOf[ids.optedConfirmed],
      optedInvited: emailOf[ids.optedInvited],
      optedPending: emailOf[ids.optedPending],
      notOpted: emailOf[ids.notOpted],
    }).toEqual({
      optedConfirmed: address(30),
      optedInvited: address(31),
      optedPending: '',
      notOpted: '',
    });
  });

  // P-1178 (TRX-952; GAP-MOD15-24; coordinator, 28 Dec 2026): an entry that left the list.
  const leave = (id: string) =>
    database.db.execute(
      sql`UPDATE waitlist_entries SET unsubscribed_at = now() WHERE id = ${id}::uuid`,
    );

  test('P-1178 the launch skips an entry that left the list: no W02, it stays confirmed', async () => {
    const stays = await entry(50, { city: city.quiet });
    const left = await entry(51, { city: city.quiet });
    await leave(left);
    const launch = { city_id: city.quiet, approval_id: await approval('executed', city.quiet) };
    const result = await runLaunch(database, recordingLogger(), { cipher: () => cipher }, launch);
    expect(result).toEqual({ sent: 1, refused: null });
    const sent = (await w02()).map((row) => row.ref);
    expect(sent).toContain(stays);
    expect(sent).not.toContain(left);
    expect([await statusOf(stays), await statusOf(left)]).toEqual(['notified', 'confirmed']);
  });

  test('P-1178 the export leaves out entries that left the list under the filter the API stores by default', async () => {
    const stays = await entry(60, { city: city.quiet, optIn: true });
    const left = await entry(61, { city: city.quiet, optIn: true });
    await leave(left);
    const ids = async (filters: Parameters<typeof writeWaitlistCsv>[2]) => {
      let text = '';
      await writeWaitlistCsv(database, cipher, filters, (chunk) => {
        text += chunk;
      });
      return text
        .trimEnd()
        .split('\r\n')
        .slice(1)
        .map((line) => line.split(',')[0]);
    };
    const kept = await ids({ city_id: city.quiet, country, unsubscribed: 'false' });
    expect(kept).toContain(stays);
    expect(kept).not.toContain(left);
    // Asked for with the toggle and its reason, the API stores no such filter: both are in.
    const all = await ids({ city_id: city.quiet, country });
    expect(all).toContain(stays);
    expect(all).toContain(left);
  });
});
