import { addressHashOf } from '../erasure/steps';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  createDatabase,
  pendingMemberObjectsSql,
  withWorkerTx,
  type Database,
} from '@1minitman/db';
import { createFieldCipher, headObject, localMasterKeySource, putObject } from '@1minitman/storage';
import { startLocalS3 } from '@1minitman/storage/testing';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { erasureLogKey, listErasureLog, type ErasureLogStorage } from '../erasure/log';
import type { ExportStorage } from '../exports/settings';
import type { MediaStorage } from '../media/settings';
import {
  databaseTestsReady,
  locked,
  LOCK_WAIT_MS,
  migrationUrl,
  workerUrl,
} from '../platform/test-database';
import { postgresFailureNotifier } from '../platform/failure-notifier';
import { testAdminHolding } from '../platform/test-admins';
import { recordingLogger } from '../platform/test-support';
import { assertNoKeptFaces, KeptFaceRemainsError } from '../erasure/kept-faces';
import { LIVENESS_FACE_REF_COLUMN } from '../verification/aws-face';
import type { LivenessVendorDeletion } from '../verification/liveness-vendor';
import { purgeCmsMedia } from '../retention/cms-media';
import { createErasureRun, ErasureRefusedError, runErasure } from './erasure-run';
import { createExportBuild, memberExportKey } from './export-build';

// erasure.run on PostgreSQL with an S3 double, as app_worker (MOD-16-WRK-02 part two, P-0697;
// TRX-474; 1MM-DB-06 §6.3–§6.4; MOD-16 rule 19). Fixtures are written by the owner login; every run
// is limited to this file's deletions; members, groups and reports are removed under the shared
// lock (consent rows are append-only, so they go in replica mode).

const lit = (ids: readonly string[]) => `{${ids.join(',')}}`;
/** A small object in the S3 double. */
const put = (target: Parameters<typeof putObject>[0], key: string, bytes: Uint8Array) =>
  putObject(target, key, {
    file: new Blob([bytes]),
    sha256: new Bun.CryptoHasher('sha256').update(bytes).digest('hex'),
    contentType: 'application/octet-stream',
  });
const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
const word = () =>
  Array.from({ length: 6 }, () => LETTERS[Math.floor(Math.random() * LETTERS.length)]).join('');

describe.skipIf(!databaseTestsReady || !migrationUrl)('erasure.run', () => {
  let worker: Database;
  const owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
  const s3 = startLocalS3();
  const target = (bucket: string) => ({
    endpoint: s3.endpoint,
    credentials: { ...s3.credentials, region: 'auto' },
    bucket,
  });
  const media: MediaStorage = {
    ok: true,
    targets: {
      quarantine: target('media-quarantine'),
      originals: target('media-originals'),
      variants: target('media-variants'),
    },
  };
  const exportsOk: ExportStorage = { ok: true, target: target('exports') };
  const storage = { media, exports: exportsOk };
  const logOk: ErasureLogStorage = { ok: true, target: target('backups') };
  const run = crypto.randomUUID().slice(0, 8);
  const users: string[] = [];
  const groups: string[] = [];
  const reports: string[] = [];
  const cases: string[] = [];
  let admin = '';
  let n = 0;

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    const [a] = await owner<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
      VALUES (${`p0697.${run}@example.com`}, 'Test Admin', 'hold', 'active', 'not-a-real-hash')
      RETURNING id::text AS id`;
    admin = a!.id;
  });

  afterAll(async () => {
    await locked(async () => {
      await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        if (users.length > 0) {
          await tx`DELETE FROM consent_records WHERE user_id = ANY (${lit(users)}::uuid[])`;
          await tx`DELETE FROM analytics_events WHERE user_id = ANY (${lit(users)}::uuid[])`;
          // Rule 18's payment rows (ON DELETE RESTRICT to the member).
          await tx`DELETE FROM transactions WHERE user_id = ANY (${lit(users)}::uuid[])`;
          await tx`DELETE FROM subscriptions WHERE user_id = ANY (${lit(users)}::uuid[])`;
        }
      });
      await owner.begin(async (tx) => {
        await tx`DELETE FROM legal_holds WHERE requested_by = ${admin}::uuid`;
        if (reports.length > 0)
          await tx`DELETE FROM reports WHERE id = ANY (${lit(reports)}::uuid[])`;
        if (cases.length > 0) {
          await tx`DELETE FROM moderation_cases WHERE id = ANY (${lit(cases)}::uuid[])`;
        }
        if (groups.length > 0) await tx`DELETE FROM groups WHERE id = ANY (${lit(groups)}::uuid[])`;
        if (users.length > 0) await tx`DELETE FROM users WHERE id = ANY (${lit(users)}::uuid[])`;
      });
    });
    if (admin) await owner`DELETE FROM admin_users WHERE id = ${admin}::uuid`;
    await owner.end();
    await worker.close();
    await s3.stop();
  }, LOCK_WAIT_MS);

  const member = async (status = 'active') => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${`p0697.${run}.${(n += 1)}@example.invalid`}, 'Synthetic', ${status}::account_status_t, 10)
      RETURNING id::text AS id`;
    users.push(row!.id);
    return row!.id;
  };

  /** A member whose own deletion was due `ago` hours ago (negative: not yet due). */
  const dueMember = async (agoHours = 1) => {
    const userId = await member();
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO account_deletions (user_id, source, reauth_method, reason_note, requested_at, scheduled_for)
      VALUES (${userId}::uuid, 'member', 'password', 'My own words',
              now() - interval '14 days' - make_interval(hours => ${agoHours}::int),
              now() - make_interval(hours => ${agoHours}::int))
      RETURNING id::text AS id`;
    await owner`UPDATE users SET status = 'deletion_pending',
                       deletion_scheduled_for = now() - make_interval(hours => ${agoHours}::int)
                 WHERE id = ${userId}::uuid`;
    return { userId, deletionId: row!.id };
  };

  const pair = async (a: string, b: string) => {
    const [low, high] = a < b ? [a, b] : [b, a];
    const [match] = await owner<{ id: string }[]>`
      INSERT INTO matches (user_a, user_b, kind, intro_expires_at)
      VALUES (${low}::uuid, ${high}::uuid, 'match', now() + interval '1 day')
      RETURNING id::text AS id`;
    const [chat] = await owner<{ id: string }[]>`
      INSERT INTO conversations (kind, user_a, user_b, match_id, state, opened_via)
      VALUES ('match', ${low}::uuid, ${high}::uuid, ${match!.id}::uuid, 'open', 'both_keep')
      RETURNING id::text AS id`;
    await owner`
      INSERT INTO messages (conversation_id, sender_id, body)
      VALUES (${chat!.id}::uuid, ${a}::uuid, 'Hello'), (${chat!.id}::uuid, ${b}::uuid, 'Hello back')`;
    await owner`UPDATE conversations SET last_sender_id = ${a}::uuid, last_message_preview = 'Hello'
                 WHERE id = ${chat!.id}::uuid`;
    return { matchId: match!.id, chatId: chat!.id };
  };

  /** An open report by `reporter` about `reported`, with its case. */
  const report = async (reporter: string, reported: string) => {
    const reportId = crypto.randomUUID();
    const [kase] = await owner<{ id: string }[]>`
      INSERT INTO moderation_cases (kind, source_table, source_id, subject_user_id, country, priority, sla_due_at)
      VALUES ('report', 'reports', ${reportId}, ${reported}::uuid, 'GH', 5, now() + interval '60 minutes')
      RETURNING id::text AS id`;
    cases.push(kase!.id);
    await owner`
      INSERT INTO reports (id, reporter_id, reported_user_id, subject_type, context, reason_key, severity,
                           sla_due_at, status, case_id)
      VALUES (${reportId}, ${reporter}::uuid, ${reported}::uuid, 'user', 'chat_actions', 'harass', 5,
              now() + interval '60 minutes', 'open', ${kase!.id}::uuid)`;
    reports.push(reportId);
    return reportId;
  };

  const group = async (
    ownerId: string,
    others: { userId: string; role: string; joined: string }[],
  ) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO groups (owner_id, name, status, guidelines_accepted_at)
      VALUES (${ownerId}::uuid, ${`Erasure ${word()}`}, 'active', now())
      RETURNING id::text AS id`;
    groups.push(row!.id);
    await owner`
      INSERT INTO group_members (group_id, user_id, role, status, joined_at)
      VALUES (${row!.id}::uuid, ${ownerId}::uuid, 'owner', 'active', now() - interval '30 days')
      ON CONFLICT (group_id, user_id) DO NOTHING`;
    for (const other of others) {
      await owner`
        INSERT INTO group_members (group_id, user_id, role, status, joined_at)
        VALUES (${row!.id}::uuid, ${other.userId}::uuid, ${other.role}::group_role_t, 'active',
                ${other.joined}::timestamptz)`;
    }
    return row!.id;
  };

  const photo = async (userId: string) => {
    const key = `u/${userId}/${crypto.randomUUID()}`;
    await put(media.targets.originals, key, new Uint8Array([1, 2, 3]));
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, face_match,
                                moderation_status)
      VALUES (${userId}::uuid, 'photo', ${key}, 'image/jpeg', 3, 'active', 'not_required', 'approved')
      RETURNING id::text AS id`;
    return { id: row!.id, key };
  };

  const archive = async (userId: string, target = exportsOk) => {
    const key = `data-exports/${crypto.randomUUID()}.zip`;
    if (target.ok && target === exportsOk) {
      await put(target.target, key, new Uint8Array([4, 5, 6]));
    }
    await owner`
      INSERT INTO data_export_requests (user_id, status, requested_on, requested_at, storage_key)
      VALUES (${userId}::uuid, 'ready', CURRENT_DATE, now(), ${key})`;
    return key;
  };

  const deletionRow = async (id: string) =>
    (
      await owner<
        {
          status: string;
          executed: boolean;
          reason_note: string | null;
          held_count: number;
          held: boolean;
          attempts: number;
          error: string | null;
        }[]
      >`SELECT status::text AS status, executed_at IS NOT NULL AS executed, reason_note, held_count,
               last_held_at IS NOT NULL AS held, attempts, error
          FROM account_deletions WHERE id = ${id}::uuid`
    ).map((r) => ({ ...r }))[0];

  // P-1406 (TRX-1181; coordinator, 1 Jan 2027): erasure counts can end up in receipts and audits,
  // so "deleted" must mean gone. An object whose delete failed after its row's transaction stays
  // listed, and the run reports it as pending (`mediaPendingDelete`) until the retry clears it.
  test('P-1406: an object delete that fails is counted as pending, not deleted; the retry clears it', async () => {
    const { userId: me, deletionId } = await dueMember();
    const image = await photo(me);
    const rendition = `u/${me}/${image.id}/card.avif`;
    await put(media.targets.variants, rendition, new Uint8Array([7, 8]));
    await owner`UPDATE media_assets
                   SET variants = ${JSON.stringify({ card: { key: rendition, mime: 'image/avif', bytes: 2 } })}::text::jsonb
                 WHERE id = ${image.id}::uuid`;
    const targets = {
      quarantine: target('media-quarantine'),
      originals: target('media-originals'),
      variants: target('media-variants'),
    };
    const down = { ...target('media-variants'), endpoint: 'http://127.0.0.1:9' };
    const broken: MediaStorage = { ok: true, targets: { ...targets, variants: down } };
    const pendingFor = async () => {
      const [row] = (await worker.db.execute(sql`
        SELECT ${pendingMemberObjectsSql(sql`${me}::uuid`)} AS n`)) as unknown as { n: number }[];
      return Number(row?.n ?? 0);
    };
    try {
      const counts = await runErasure(
        worker,
        { media: broken, exports: exportsOk },
        { onlyIds: [deletionId] },
      );
      // The asset's row is erased (media 1); its rendition's delete failed (pending 1).
      expect(counts).toEqual({
        executed: 1,
        held: 0,
        failed: 0,
        media: 1,
        mediaPendingDelete: 1,
        exports: 0,
      });
      expect(await pendingFor()).toBe(1);
      expect(s3.objects.has(`media-originals/${image.key}`)).toBe(false);
      expect(s3.objects.has(`media-variants/${rendition}`)).toBe(true);
      // The retry (retention.purge's cms-media part) deletes it: nothing pending any more.
      const listed = await owner<{ id: string }[]>`
        SELECT id::text AS id FROM media_object_deletions WHERE storage_key = ${rendition}`;
      const retried = await purgeCmsMedia(worker, targets, {
        onlyMediaIds: [],
        onlyDeletionIds: listed.map((row) => row.id),
        deleteTimeoutMs: 1_000,
      });
      expect(retried.retriedDeleted).toBe(1);
      expect(await pendingFor()).toBe(0);
      expect(s3.objects.has(`media-variants/${rendition}`)).toBe(false);
    } finally {
      await owner`DELETE FROM media_object_deletions WHERE storage_key = ${rendition}`;
    }
  });

  test('a due deletion: the tombstone, the rows, the objects; a held conversation, its match and the report stay', async () => {
    const { userId: me, deletionId } = await dueMember();
    const [friend, reporter, heir, plain] = [
      await member(),
      await member(),
      await member(),
      await member(),
    ];
    const gone = await pair(me, friend);
    const held = await pair(me, reporter);
    const reportId = await report(reporter, me);
    const transferred = await group(me, [
      { userId: plain, role: 'member', joined: '2026-11-01T00:00:00Z' },
      { userId: heir, role: 'admin', joined: '2026-12-01T00:00:00Z' },
    ]);
    const lonely = await group(me, []);
    const image = await photo(me);
    const zip = await archive(me);
    await owner`INSERT INTO consent_records (user_id, kind, action, version, screen_code)
                VALUES (${me}::uuid, 'terms', 'granted', 'v1', 'C1')`;
    await owner`INSERT INTO login_attempts (user_id, identifier_hash, method, success)
                VALUES (${me}::uuid, sha256(convert_to(${me}, 'UTF8')), 'password', true)`;

    const counts = await runErasure(worker, storage, { onlyIds: [deletionId] });
    expect(counts).toEqual({
      executed: 1,
      held: 0,
      failed: 0,
      media: 1,
      mediaPendingDelete: 0,
      exports: 1,
    });

    const [tomb] = await owner<Record<string, unknown>[]>`
      SELECT status::text AS status, deleted_at IS NOT NULL AS deleted, deletion_scheduled_for,
             email::text AS email, first_name, last_name, role::text AS role, plan::text AS plan
        FROM users WHERE id = ${me}::uuid`;
    expect({ ...tomb }).toEqual({
      status: 'deleted',
      deleted: true,
      deletion_scheduled_for: null,
      email: `erased-${me}@erased.invalid`,
      first_name: 'Erased',
      last_name: null,
      role: 'BASIC',
      plan: 'free',
    });
    expect(await deletionRow(deletionId)).toEqual(
      expect.objectContaining({ status: 'executed', executed: true, reason_note: null }),
    );
    // The plain conversation and its match went; the reported one stays, with both messages.
    const chats = await owner<
      { id: string; last_sender_id: string | null; preview: string | null }[]
    >`
      SELECT id::text AS id, last_sender_id::text AS last_sender_id, last_message_preview AS preview
        FROM conversations WHERE id = ANY (${lit([gone.chatId, held.chatId])}::uuid[])`;
    expect(chats.map((c) => ({ ...c }))).toEqual([
      { id: held.chatId, last_sender_id: null, preview: null },
    ]);
    const [{ messages }] = (await owner<{ messages: number }[]>`
      SELECT count(*)::int AS messages FROM messages WHERE conversation_id = ${held.chatId}::uuid`) as unknown as [
      { messages: number },
    ];
    expect(messages).toBe(2);
    const matches = await owner<{ id: string }[]>`
      SELECT id::text AS id FROM matches WHERE id = ANY (${lit([gone.matchId, held.matchId])}::uuid[])`;
    expect(matches.map((m) => m.id)).toEqual([held.matchId]);
    // The report stays, without the member (0105's rule, tombstone variant).
    const [kept] = await owner<{ reported: string | null; reporter: string | null }[]>`
      SELECT reported_user_id::text AS reported, reporter_id::text AS reporter
        FROM reports WHERE id = ${reportId}::uuid`;
    expect({ ...kept }).toEqual({ reported: null, reporter });
    // Groups: the admin inherits one; the other, with no one left, is closed.
    const owned = await owner<{ id: string; owner_id: string; status: string }[]>`
      SELECT id::text AS id, owner_id::text AS owner_id, status::text AS status FROM groups
       WHERE id = ANY (${lit([transferred, lonely])}::uuid[]) ORDER BY id = ${transferred}::uuid DESC`;
    expect(owned.map((g) => ({ ...g }))).toEqual([
      { id: transferred, owner_id: heir, status: 'active' },
      { id: lonely, owner_id: me, status: 'deleted' },
    ]);
    const [{ role }] = (await owner<{ role: string }[]>`
      SELECT role::text AS role FROM group_members
       WHERE group_id = ${transferred}::uuid AND user_id = ${heir}::uuid`) as unknown as [
      { role: string },
    ];
    expect(role).toBe('owner');
    expect(
      await owner`SELECT 1 FROM group_members WHERE user_id = ${me}::uuid`.then((r) => r.length),
    ).toBe(0);
    // Objects and their rows are gone; consent stays on the tombstone; the log loses the member.
    expect(await headObject(media.targets.originals, image.key)).toBeNull();
    expect(await headObject(exportsOk.target, zip)).toBeNull();
    expect(
      await owner`SELECT 1 FROM media_assets WHERE id = ${image.id}::uuid`.then((r) => r.length),
    ).toBe(0);
    expect(
      await owner`SELECT 1 FROM data_export_requests WHERE user_id = ${me}::uuid`.then(
        (r) => r.length,
      ),
    ).toBe(0);
    expect(
      await owner`SELECT 1 FROM consent_records WHERE user_id = ${me}::uuid`.then((r) => r.length),
    ).toBe(1);
    expect(
      await owner`SELECT 1 FROM login_attempts WHERE user_id = ${me}::uuid`.then((r) => r.length),
    ).toBe(0);

    // A second run finds nothing due.
    expect(await runErasure(worker, storage, { onlyIds: [deletionId] })).toEqual({
      executed: 0,
      held: 0,
      failed: 0,
      media: 0,
      mediaPendingDelete: 0,
      exports: 0,
    });
  });

  test('P-1037: the member’s webhook bodies are emptied, by every match, before the e-mail and the contacts go; others and waiting rows stay', async () => {
    const { userId: me, deletionId } = await dueMember();
    const other = await member();
    const [mine0] = await owner<{ email: string }[]>`
      SELECT email::text AS email FROM users WHERE id = ${me}::uuid`;
    const email = mine0!.email;
    const phone = `+23480${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
    await owner`INSERT INTO trusted_contacts (user_id, name, phone) VALUES (${me}::uuid, 'Synthetic', ${phone})`;
    const [price] = await owner<{ id: string; product: string }[]>`
      SELECT pr.id::text AS id, pr.product_id::text AS product FROM prices pr
       WHERE pr.provider = 'flutterwave' AND pr.valid_to IS NULL LIMIT 1`;
    const txRef = `fwh.${run}.${crypto.randomUUID()}`;
    await owner`
      INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                idempotency_key, kind, status, amount_usd_cents, payment_method,
                                occurred_at, environment)
      VALUES (${me}::uuid, ${price!.product}::smallint, ${price!.id}::uuid, 'flutterwave', ${txRef},
              ${`flutterwave:${txRef}`}, 'purchase', 'succeeded', 250, 'card', now(), 'sandbox')`;
    const hook = async (provider: string, payload: unknown, status = 'processed') => {
      const [row] = await owner<{ id: string }[]>`
        INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload, status)
        VALUES (${provider}, ${`p1037.${run}.${crypto.randomUUID()}`}, 'x', true,
                ${JSON.stringify(payload)}::text::jsonb, ${status})
        RETURNING id::text AS id`;
      return row!.id;
    };
    const mine = [
      await hook('revenuecat', { event: { app_user_id: me } }),
      await hook('flutterwave', { source: 'stop', data: { member_id: me } }),
      await hook('flutterwave', { event: 'charge.completed', data: { tx_ref: txRef } }),
      await hook('flutterwave', { data: { customer: { email: email.toUpperCase() } } }),
      await hook('resend', { type: 'email.bounced', data: { to: [`  ${email.toUpperCase()} `] } }),
      await hook('resend', { type: 'email.complained', data: { to: email } }),
      await hook('twilio', { from: phone, reply: 'yes' }),
    ];
    // An event that changed the member's subscription, whatever its body names (here nothing of theirs).
    const [subscription] = await owner<{ id: string }[]>`
      INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                 status, current_period_start, current_period_end)
      VALUES (${me}::uuid, 'premium', ${price!.id}::uuid, 'flutterwave', ${`s.${txRef}`},
              'lapsed', now() - interval '40 days', now() - interval '10 days')
      RETURNING id::text AS id`;
    const linked = await hook('flutterwave', { event: 'charge.completed', data: { id: 7 } });
    await owner`
      INSERT INTO subscription_events (subscription_id, event, occurred_at, webhook_event_id)
      VALUES (${subscription!.id}::uuid, 'created', now(), ${linked}::uuid)`;
    mine.push(linked);
    const kept = [
      await hook('revenuecat', { event: { app_user_id: other } }),
      // A hand-off not yet applied (as erasure's own cancel would be) waits for the worker.
      await hook('flutterwave', { source: 'pause', data: { member_id: me } }, 'received'),
    ];
    expect((await runErasure(worker, storage, { onlyIds: [deletionId] })).executed).toBe(1);
    const rows = await owner<{ id: string; empty: boolean; scrubbed: boolean }[]>`
      SELECT id::text AS id, payload = '{}'::jsonb AS empty, scrubbed_at IS NOT NULL AS scrubbed
        FROM webhook_events WHERE id = ANY(${lit([...mine, ...kept])}::uuid[])`;
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(mine.map((id) => byId.get(id))).toEqual(
      mine.map((id) => ({ id, empty: true, scrubbed: true })),
    );
    expect(kept.map((id) => byId.get(id))).toEqual(
      kept.map((id) => ({ id, empty: false, scrubbed: false })),
    );
    await owner`DELETE FROM webhook_events WHERE id = ANY(${lit([...mine, ...kept])}::uuid[])`;
    // Nothing of this test outlives it: the event and the subscription it hangs on go together
    // (a dump taken by another suite must find no event without its subscription).
    await owner`DELETE FROM subscription_events WHERE subscription_id = ${subscription!.id}::uuid`;
    await owner`DELETE FROM subscriptions WHERE id = ${subscription!.id}::uuid`;
  });

  test('MOD-18 rule 10: the erased member’s analytics events are deleted; another member’s stay', async () => {
    const { userId: me, deletionId } = await dueMember();
    const other = await member();
    for (const who of [me, me, other]) {
      await owner`INSERT INTO analytics_events (occurred_at, user_id, event_name, country)
                  VALUES (now() - interval '1 day', ${who}::uuid, 'd1.deck.view', 'NG')`;
    }
    const events = async (who: string) =>
      (
        await owner<{ n: number }[]>`
          SELECT count(*)::int AS n FROM analytics_events WHERE user_id = ${who}::uuid`
      )[0]!.n;
    expect([await events(me), await events(other)]).toEqual([2, 1]);
    expect((await runErasure(worker, storage, { onlyIds: [deletionId] })).executed).toBe(1);
    expect([await events(me), await events(other)]).toEqual([0, 1]);
  });

  test('P-1059: data held by the address goes too: the newsletter subscription and waitlist entry, and the contact messages are brought due', async () => {
    const { userId: me, deletionId } = await dueMember();
    const [found] = await owner<{ email: string }[]>`
      SELECT email::text AS email FROM users WHERE id = ${me}::uuid`;
    const email = found!.email;
    const someone = `p1059.${run}.other@example.invalid`;
    const subscribe = async (address: string) => {
      const [row] = await owner<{ id: string }[]>`
        INSERT INTO newsletter_subscribers (id, email_hash, status, consent_text_hash)
        VALUES (gen_random_uuid(), ${addressHashOf(address)}, 'confirmed', ${addressHashOf('consent')})
        RETURNING id::text AS id`;
      return row!.id;
    };
    const join = async (address: string) => {
      const [row] = await owner<{ id: string }[]>`
        INSERT INTO waitlist_entries (id, channel, identifier_enc, identifier_hash, city_text, country,
                                      status, consented_at, marketing_opt_in)
        VALUES (gen_random_uuid(), 'email', ${Buffer.from('sealed')}, ${addressHashOf(address)},
                'Erase Town', 'NG', 'pending', now(), false)
        RETURNING id::text AS id`;
      return row!.id;
    };
    const write = async (address: string, retention: string | null = '30 days') => {
      const [row] = await owner<{ id: string }[]>`
        INSERT INTO contact_submissions (kind, name, email, message, retention_until)
        VALUES ('support', 'Synthetic', ${address}::citext, 'Synthetic message',
                now() + ${retention}::interval)
        RETURNING id::text AS id`;
      return row!.id;
    };
    // The address as the member typed it on the website: other case, spaces around it.
    const mine = {
      newsletter: await subscribe(` ${email.toUpperCase()} `),
      waitlist: await join(email),
      contact: await write(email.toUpperCase()),
      // One with no retention date yet (review of #1027): brought due too.
      undated: await write(email, null),
    };
    const theirs = {
      newsletter: await subscribe(someone),
      waitlist: await join(someone),
      contact: await write(someone),
    };
    try {
      const counts = await runErasure(worker, storage, { onlyIds: [deletionId] });
      expect(counts.executed).toBe(1);
      const exists = async (table: string, id: string) =>
        (await owner.unsafe(`SELECT 1 FROM ${table} WHERE id = $1::uuid`, [id])).length === 1;
      expect({
        newsletter: await exists('newsletter_subscribers', mine.newsletter),
        waitlist: await exists('waitlist_entries', mine.waitlist),
        otherNewsletter: await exists('newsletter_subscribers', theirs.newsletter),
        otherWaitlist: await exists('waitlist_entries', theirs.waitlist),
      }).toEqual({
        newsletter: false,
        waitlist: false,
        otherNewsletter: true,
        otherWaitlist: true,
      });
      const due = async (id: string) =>
        (
          await owner<{ due: boolean }[]>`
            SELECT retention_until <= now() AS due FROM contact_submissions WHERE id = ${id}::uuid`
        )[0]!.due;
      // contact.retention deletes a due submission with its attachments (its own tests).
      expect({
        mine: await due(mine.contact),
        undated: await due(mine.undated),
        theirs: await due(theirs.contact),
      }).toEqual({ mine: true, undated: true, theirs: false });
    } finally {
      await owner`DELETE FROM newsletter_subscribers WHERE id = ANY(${[mine.newsletter, theirs.newsletter]}::uuid[])`;
      await owner`DELETE FROM waitlist_entries WHERE id = ANY(${[mine.waitlist, theirs.waitlist]}::uuid[])`;
      await owner`DELETE FROM contact_submissions WHERE id = ANY(${[mine.contact, mine.undated, theirs.contact]}::uuid[])`;
    }
  });

  test('rule 18: payment rows stay on the tombstone without their personal fields; the face fingerprint stays only when the deletion keeps it', async () => {
    const [price] = await owner<{ id: string; product: number }[]>`
      SELECT pr.id::text AS id, pr.product_id::int AS product FROM prices pr
        JOIN products p ON p.id = pr.product_id
       WHERE p.code = 'premium_monthly' AND pr.provider = 'flutterwave'
       ORDER BY pr.version DESC LIMIT 1`;
    // A bystander's device, so only erasure's billing step can clear the link (the member's own
    // devices go with the member, which would null it through the foreign key).
    const bystander = await member();
    const [device] = await owner<{ id: string }[]>`
      INSERT INTO devices (user_id, fingerprint_hash, platform, model)
      VALUES (${bystander}::uuid, sha256(convert_to(${bystander}, 'UTF8')), 'android', 'Pixel 9')
      RETURNING id::text AS id`;
    const pay = async (userId: string) => {
      const ref = crypto.randomUUID();
      const [txn] = await owner<{ id: string }[]>`
        INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                  idempotency_key, kind, status, amount_usd_cents, payment_method,
                                  environment, card_last4, ip_country, device_id)
        VALUES (${userId}::uuid, ${price!.product}::smallint, ${price!.id}::uuid, 'flutterwave',
                ${`flw-${ref}`}, ${`erasure-${ref}`}, 'purchase', 'succeeded', 975, 'card', 'sandbox',
                '4242', 'GH', ${device!.id}::uuid)
        RETURNING id::text AS id`;
      const [sub] = await owner<{ id: string }[]>`
        INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                   status, current_period_start, current_period_end, cancel_reason,
                                   paused_reason)
        VALUES (${userId}::uuid, 'premium', ${price!.id}::uuid, 'flutterwave', ${`s.${ref}`},
                'lapsed', now() - interval '40 days', now() - interval '10 days', 'cost', 'suspension')
        RETURNING id::text AS id`;
      await owner`
        INSERT INTO face_templates (user_id, vendor, vendor_template_ref_enc, dedupe_fingerprint)
        VALUES (${userId}::uuid, 'synthetic', decode('00', 'hex'), sha256(convert_to(${ref}, 'UTF8')))`;
      return { transactionId: txn!.id, subscriptionId: sub!.id };
    };
    const plain = await dueMember();
    const banned = await dueMember();
    // A live ban sets the flag (P-0797); here it is set by hand so the engine is proved alone.
    await owner`UPDATE account_deletions SET keep_face_fingerprint = true
                 WHERE id = ${banned.deletionId}::uuid`;
    const rows = { plain: await pay(plain.userId), banned: await pay(banned.userId) };

    const counts = await runErasure(worker, storage, {
      onlyIds: [plain.deletionId, banned.deletionId],
    });
    expect(counts).toMatchObject({ executed: 2, held: 0, failed: 0 });

    for (const [who, { userId }] of [
      ['plain', plain],
      ['banned', banned],
    ] as const) {
      const [txn] = await owner<Record<string, unknown>[]>`
        SELECT user_id::text AS user_id, amount_usd_cents::int AS amount_usd_cents, card_last4,
               ip_country, device_id
          FROM transactions WHERE id = ${rows[who].transactionId}::uuid`;
      expect({ ...txn }).toEqual({
        user_id: userId,
        amount_usd_cents: 975,
        card_last4: null,
        ip_country: null,
        device_id: null,
      });
      const [sub] = await owner<Record<string, unknown>[]>`
        SELECT user_id::text AS user_id, cancel_reason, paused_reason
          FROM subscriptions WHERE id = ${rows[who].subscriptionId}::uuid`;
      expect({ ...sub }).toEqual({ user_id: userId, cancel_reason: null, paused_reason: null });
      // The member the rows point at is the pseudonymised tombstone.
      const [tomb] = await owner<{ email: string; first_name: string }[]>`
        SELECT email::text AS email, first_name FROM users WHERE id = ${userId}::uuid`;
      expect({ ...tomb }).toEqual({
        email: `erased-${userId}@erased.invalid`,
        first_name: 'Erased',
      });
    }
    const fingerprints = await owner<{ user_id: string; deleted: boolean; kept: boolean }[]>`
      SELECT user_id::text AS user_id, deleted_at IS NOT NULL AS deleted,
             dedupe_fingerprint IS NOT NULL AS kept
        FROM face_templates WHERE user_id = ANY (${lit([plain.userId, banned.userId])}::uuid[])`;
    expect(
      Object.fromEntries(
        fingerprints.map((f) => [f.user_id, { deleted: f.deleted, kept: f.kept }]),
      ),
    ).toEqual({
      [plain.userId]: { deleted: true, kept: false },
      [banned.userId]: { deleted: true, kept: true },
    });
  });

  test('what must stay does: an open escalation, an open age check and its photo, a post under a held report, an empty held conversation', async () => {
    const { userId: me, deletionId } = await dueMember();
    const other = await member();
    await owner`
      INSERT INTO safety_escalations (user_id, kind, status)
      VALUES (${me}::uuid, 'need_help', 'open'), (${me}::uuid, 'need_help', 'resolved')`;
    const ageCheck = await photo(me);
    await owner`
      INSERT INTO age_verification_requests (user_id, status, media_id)
      VALUES (${me}::uuid, 'open', ${ageCheck.id}::uuid)`;
    await owner`
      INSERT INTO age_verification_requests (user_id, status, decided_at)
      VALUES (${me}::uuid, 'passed', now())`;
    const room = await group(other, [
      { userId: me, role: 'member', joined: '2026-11-01T00:00:00Z' },
    ]);
    const posts = await owner<{ id: string }[]>`
      INSERT INTO group_messages (group_id, sender_id, kind, body)
      VALUES (${room}::uuid, ${me}::uuid, 'text', 'Kept as evidence'),
             (${room}::uuid, ${me}::uuid, 'text', 'Ordinary post')
      RETURNING id::text AS id`;
    const [heldPost, plainPost] = [posts[0]!.id, posts[1]!.id];
    const [kase] = await owner<{ id: string }[]>`
      INSERT INTO moderation_cases (kind, source_table, source_id, subject_user_id, country, priority, sla_due_at)
      VALUES ('report', 'reports', ${crypto.randomUUID()}, ${me}::uuid, 'GH', 5, now() + interval '60 minutes')
      RETURNING id::text AS id`;
    cases.push(kase!.id);
    // A resolved report: only its own legal hold keeps the post.
    const [postReport] = await owner<{ id: string }[]>`
      INSERT INTO reports (reporter_id, reported_user_id, subject_type, subject_id, context, reason_key,
                           severity, sla_due_at, status, case_id)
      VALUES (${other}::uuid, ${me}::uuid, 'group_message', ${heldPost}::uuid, 'group_info', 'harass', 5,
              now() + interval '60 minutes', 'actioned', ${kase!.id}::uuid)
      RETURNING id::text AS id`;
    reports.push(postReport!.id);
    await owner`INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
                VALUES ('report', ${postReport!.id}::uuid, 'Synthetic hold', ${admin}::uuid,
                        now() + interval '30 days', 'live')`;
    // A conversation with no messages, under its own hold.
    const [low, high] = me < other ? [me, other] : [other, me];
    const [match] = await owner<{ id: string }[]>`
      INSERT INTO matches (user_a, user_b, kind, intro_expires_at)
      VALUES (${low}::uuid, ${high}::uuid, 'match', now() + interval '1 day') RETURNING id::text AS id`;
    const [chat] = await owner<{ id: string }[]>`
      INSERT INTO conversations (kind, user_a, user_b, match_id, state, opened_via)
      VALUES ('match', ${low}::uuid, ${high}::uuid, ${match!.id}::uuid, 'open', 'both_keep')
      RETURNING id::text AS id`;
    await owner`INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
                VALUES ('conversation', ${chat!.id}::uuid, 'Synthetic hold', ${admin}::uuid,
                        now() + interval '30 days', 'live')`;

    expect(await runErasure(worker, storage, { onlyIds: [deletionId] })).toEqual(
      expect.objectContaining({ executed: 1, failed: 0 }),
    );
    const escalations = await owner<{ status: string }[]>`
      SELECT status FROM safety_escalations WHERE user_id = ${me}::uuid`;
    expect(escalations.map((e) => e.status)).toEqual(['open']);
    const checks = await owner<{ status: string; media: string | null }[]>`
      SELECT status, media_id::text AS media FROM age_verification_requests WHERE user_id = ${me}::uuid`;
    expect(checks.map((c) => ({ ...c }))).toEqual([{ status: 'open', media: ageCheck.id }]);
    const [asset] = await owner<{ deleted: boolean }[]>`
      SELECT deleted_at IS NOT NULL AS deleted FROM media_assets WHERE id = ${ageCheck.id}::uuid`;
    expect(asset?.deleted).toBe(false);
    expect(await headObject(media.targets.originals, ageCheck.key)).not.toBeNull();
    const left = await owner<{ id: string }[]>`
      SELECT id::text AS id FROM group_messages WHERE id = ANY (${lit([heldPost, plainPost])}::uuid[])`;
    expect(left.map((p) => p.id)).toEqual([heldPost]);
    expect(
      await owner`SELECT 1 FROM conversations WHERE id = ${chat!.id}::uuid`.then((r) => r.length),
    ).toBe(1);
    expect(
      await owner`SELECT 1 FROM matches WHERE id = ${match!.id}::uuid`.then((r) => r.length),
    ).toBe(1);
  });

  test('erase_member_entitlements acts only on a tombstone whose deletion is scheduled and due (55000)', async () => {
    const asWorker = postgres(workerUrl ?? '', { max: 1, onnotice: () => {} });
    try {
      const call = (userId: string) =>
        asWorker`SELECT * FROM erase_member_entitlements(${userId}::uuid)`;
      // A live member, though the deletion is due.
      const live = await dueMember();
      await expect(call(live.userId)).rejects.toMatchObject({ code: '55000' });
      // A tombstone whose deletion is not yet due.
      const early = await dueMember(-24);
      await owner`UPDATE users SET status = 'deleted', deletion_scheduled_for = NULL, deleted_at = now()
                   WHERE id = ${early.userId}::uuid`;
      await expect(call(early.userId)).rejects.toMatchObject({ code: '55000' });
      // A tombstone whose deletion is due but no longer scheduled.
      const cancelled = await dueMember();
      await owner`UPDATE account_deletions SET status = 'cancelled', cancelled_at = now()
                   WHERE id = ${cancelled.deletionId}::uuid`;
      await owner`UPDATE users SET status = 'deleted', deletion_scheduled_for = NULL, deleted_at = now()
                   WHERE id = ${cancelled.userId}::uuid`;
      await expect(call(cancelled.userId)).rejects.toMatchObject({ code: '55000' });
      // The one case it accepts.
      const due = await dueMember();
      await owner`UPDATE users SET status = 'deleted', deletion_scheduled_for = NULL, deleted_at = now()
                   WHERE id = ${due.userId}::uuid`;
      const [counts] = await call(due.userId);
      expect({ ...counts }).toEqual({ o_grants: 0, o_history: 0 });
    } finally {
      await asWorker.end();
    }
  });

  // P-0708 (TRX-486): an export build and an erasure of the same member, interleaved both ways.
  test('a build that finishes after the erasure deleted its row removes its own archive', async () => {
    const { userId: me, deletionId } = await dueMember();
    const [request] = await owner<{ id: string }[]>`
      INSERT INTO data_export_requests (user_id, status, requested_on, requested_at)
      VALUES (${me}::uuid, 'requested', CURRENT_DATE, now() - interval '1 day')
      RETURNING id::text AS id`;
    const logger = recordingLogger();
    let erased = 0;
    await createExportBuild({
      storage: () => exportsOk,
      media: () => media,
      // This request only (P-1460): another suite's export, due earlier, is never built here.
      onlyIds: [request!.id],
      // The erasure runs after the archive is stored and before the build ends its claim.
      beforeFinish: async () => {
        erased = (await runErasure(worker, storage, { onlyIds: [deletionId] })).executed;
      },
    }).handle({}, { database: worker, logger });

    expect(erased).toBe(1);
    expect(
      await owner`SELECT 1 FROM data_export_requests WHERE id = ${request!.id}::uuid`.then(
        (r) => r.length,
      ),
    ).toBe(0);
    expect(await headObject(exportsOk.target, memberExportKey(request!.id))).toBeNull();
    expect(logger.lines.some((line) => line.message.includes('archive removed'))).toBe(true);
  });

  test('an archive recorded after the erasure deleted the ones it saw is deleted after the transaction', async () => {
    const { userId: me, deletionId } = await dueMember();
    const [request] = await owner<{ id: string }[]>`
      INSERT INTO data_export_requests (user_id, status, requested_on, requested_at, claimed_at)
      VALUES (${me}::uuid, 'building', CURRENT_DATE, now(), now())
      RETURNING id::text AS id`;
    const key = memberExportKey(request!.id);

    const counts = await runErasure(worker, storage, {
      onlyIds: [deletionId],
      // A build finishes between the archive deletes and the transaction.
      afterArchives: async () => {
        await put(exportsOk.target, key, new Uint8Array([7, 8, 9]));
        await owner`
          UPDATE data_export_requests SET status = 'ready', storage_key = ${key}, bytes = 3,
                 ready_at = now(), link_expires_at = now() + interval '7 days'
           WHERE id = ${request!.id}::uuid`;
      },
    });
    expect(counts).toEqual(expect.objectContaining({ executed: 1, exports: 1 }));
    expect(await headObject(exportsOk.target, key)).toBeNull();
  });

  test('GAP-MOD16-62: the one-way face fingerprint stays only when the deletion keeps it (a ban); otherwise it goes with the template', async () => {
    const withTemplate = async (keep: boolean) => {
      const due = await dueMember();
      await owner`UPDATE account_deletions SET keep_face_fingerprint = ${keep}
                   WHERE id = ${due.deletionId}::uuid`;
      await owner`
        INSERT INTO face_templates (user_id, vendor, vendor_template_ref_enc, dedupe_fingerprint,
                                    vendor_face_ref_hash)
        VALUES (${due.userId}::uuid, 'aws_rekognition', ${Buffer.from('sealed-ref')},
                ${Buffer.from(crypto.getRandomValues(new Uint8Array(32)))},
                ${Buffer.from(crypto.getRandomValues(new Uint8Array(32)))})`;
      return due;
    };
    // Banned when scheduled (kept), and banned then unbanned before the erasure (cleared: P-0797).
    const banned = await withTemplate(true);
    const unbanned = await withTemplate(false);
    const counts = await runErasure(worker, storage, {
      onlyIds: [banned.deletionId, unbanned.deletionId],
    });
    expect(counts).toMatchObject({ executed: 2, held: 0, failed: 0 });
    const templateOf = async (userId: string) => {
      const [row] = await owner<{ deleted: boolean; fingerprint: boolean; ref_hash: boolean }[]>`
        SELECT deleted_at IS NOT NULL AS deleted, dedupe_fingerprint IS NOT NULL AS fingerprint,
               vendor_face_ref_hash IS NOT NULL AS ref_hash
          FROM face_templates WHERE user_id = ${userId}::uuid`;
      return row;
    };
    expect(await templateOf(banned.userId)).toEqual({
      deleted: true,
      fingerprint: true,
      ref_hash: true,
    });
    expect(await templateOf(unbanned.userId)).toEqual({
      deleted: true,
      fingerprint: false,
      ref_hash: false,
    });
  });

  test('P-1363 (GAP-MOD06-38): a FaceId still kept or orphaned on a session is deleted at AWS before the rows go', async () => {
    const cipher = createFieldCipher(
      localMasterKeySource(crypto.getRandomValues(new Uint8Array(32))),
    );
    const withFaces = async () => {
      const due = await dueMember();
      const [session] = await owner<{ id: string }[]>`
        INSERT INTO liveness_sessions (user_id, vendor, vendor_session_id, attempt_no, status,
                                       completed_at, orphan_face_id)
        VALUES (${due.userId}::uuid, 'aws_rekognition', ${`p1363-${crypto.randomUUID()}`}, 1, 'pass',
                now(), ${`orphan-${due.userId}`})
        RETURNING id::text AS id`;
      const sealed = await cipher.encrypt(
        LIVENESS_FACE_REF_COLUMN,
        session!.id,
        new TextEncoder().encode(`kept-${due.userId}`),
      );
      await owner`UPDATE liveness_sessions SET vendor_face_ref_enc = ${Buffer.from(sealed)}
                   WHERE id = ${session!.id}::uuid`;
      return { ...due, sessionId: session!.id };
    };
    const sessionsOf = async (userId: string) =>
      (
        await owner<{ n: number }[]>`
          SELECT count(*)::int AS n FROM liveness_sessions WHERE user_id = ${userId}::uuid`
      )[0]!.n;
    const deleted: string[] = [];
    const vendorOk: LivenessVendorDeletion = {
      name: 'recording',
      deleteTemplate: ({ templateRef }) => (
        deleted.push(new TextDecoder().decode(templateRef)),
        Promise.resolve()
      ),
      deleteSessionVideo: () => Promise.resolve(),
    };

    // No vendor, or the vendor refusing: the attempt fails and nothing is erased.
    const waiting = await withFaces();
    expect(await runErasure(worker, storage, { onlyIds: [waiting.deletionId] })).toMatchObject({
      executed: 0,
      failed: 1,
    });
    const refusing: LivenessVendorDeletion = {
      ...vendorOk,
      deleteTemplate: () => Promise.reject(new Error('vendor down')),
    };
    expect(
      await runErasure(
        worker,
        { ...storage, faces: { vendor: refusing, cipher } },
        {
          onlyIds: [waiting.deletionId],
        },
      ),
    ).toMatchObject({ executed: 0, failed: 1 });
    expect(await sessionsOf(waiting.userId)).toBe(1);
    expect((await deletionRow(waiting.deletionId))!.status).toBe('scheduled');

    // With the vendor and the field key: both faces go at AWS, then the member is erased.
    expect(
      await runErasure(
        worker,
        { ...storage, faces: { vendor: vendorOk, cipher } },
        {
          onlyIds: [waiting.deletionId],
        },
      ),
    ).toMatchObject({ executed: 1, failed: 0 });
    expect(deleted.sort()).toEqual([`kept-${waiting.userId}`, `orphan-${waiting.userId}`].sort());
    expect(await sessionsOf(waiting.userId)).toBe(0);
    expect((await deletionRow(waiting.deletionId))!.status).toBe('executed');
  });

  test('P-1363: the erasing transaction refuses while a session still keeps a face', async () => {
    const due = await dueMember();
    await owner`
      INSERT INTO liveness_sessions (user_id, vendor, vendor_session_id, attempt_no, status,
                                     completed_at, orphan_face_id)
      VALUES (${due.userId}::uuid, 'aws_rekognition', ${`p1363-${crypto.randomUUID()}`}, 1, 'pass',
              now(), 'late-face')`;
    const refused = await withWorkerTx(worker, (tx) => assertNoKeptFaces(tx, due.userId)).catch(
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(KeptFaceRemainsError);
    const other = await member();
    expect(await withWorkerTx(worker, (tx) => assertNoKeptFaces(tx, other))).toBeUndefined();
  });

  test('P-1063: a reported photo of the erased member is frozen in the run, before its live objects go; the copy stays', async () => {
    const { userId: me, deletionId } = await dueMember();
    const reporter = await member();
    const reportId = await report(reporter, me);
    // A processed photo: its clean original and its `review` rendition.
    const image = await photo(me);
    const renditionKey = `u/${me}/${image.id}/review.webp`;
    await put(media.targets.variants, renditionKey, new Uint8Array([7, 8, 9]));
    await owner`UPDATE media_assets
                   SET variants = ${JSON.stringify({ review: { key: renditionKey, mime: 'image/webp', bytes: 3 } })}::text::jsonb
                 WHERE id = ${image.id}::uuid`;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO report_evidence (report_id, kind, media_id)
      VALUES (${reportId}::uuid, 'media', ${image.id}::uuid) RETURNING id::text AS id`;

    const counts = await runErasure(worker, storage, { onlyIds: [deletionId] });
    expect(counts).toEqual({
      executed: 1,
      held: 0,
      failed: 0,
      media: 1,
      mediaPendingDelete: 0,
      exports: 0,
    });

    // The copy was made from the live rendition, so before the purge deleted it.
    const copyKey = `e/frozen/r/${reportId}/${row!.id}`;
    const [evidence] = await owner<
      { frozen_state: string; frozen_key: string; frozen_mime: string; media_id: string | null }[]
    >`SELECT frozen_state, frozen_key, frozen_mime, media_id::text AS media_id
        FROM report_evidence WHERE id = ${row!.id}::uuid`;
    expect(evidence).toEqual({
      frozen_state: 'copied',
      frozen_key: copyKey,
      frozen_mime: 'image/webp',
      media_id: null,
    });
    expect(await headObject(media.targets.originals, copyKey)).toEqual(
      expect.objectContaining({ bytes: 3 }),
    );
    // The live objects and the asset row are gone.
    expect(await headObject(media.targets.originals, image.key)).toBeNull();
    expect(await headObject(media.targets.variants, renditionKey)).toBeNull();
    expect(
      await owner`SELECT 1 FROM media_assets WHERE id = ${image.id}::uuid`.then((r) => r.length),
    ).toBe(0);
  });

  test('P-1063: a frozen copy that cannot be written fails the deletion before anything goes', async () => {
    const { userId: me, deletionId } = await dueMember();
    const reporter = await member();
    const reportId = await report(reporter, me);
    const image = await photo(me);
    const renditionKey = `u/${me}/${image.id}/review.webp`;
    await put(media.targets.variants, renditionKey, new Uint8Array([7, 8, 9]));
    await owner`UPDATE media_assets
                   SET variants = ${JSON.stringify({ review: { key: renditionKey, mime: 'image/webp', bytes: 3 } })}::text::jsonb
                 WHERE id = ${image.id}::uuid`;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO report_evidence (report_id, kind, media_id)
      VALUES (${reportId}::uuid, 'media', ${image.id}::uuid) RETURNING id::text AS id`;
    // The evidence token's store is unreachable: the rendition reads, the copy cannot be written.
    const unreachable = { ...media.targets.originals, endpoint: 'http://127.0.0.1:9' };
    const broken: MediaStorage = {
      ...(media as Extract<MediaStorage, { ok: true }>),
      evidence: { quarantine: unreachable, originals: unreachable },
    };

    const counts = await runErasure(
      worker,
      { media: broken, exports: exportsOk },
      { onlyIds: [deletionId], logger: recordingLogger() },
    );
    expect(counts).toEqual({
      executed: 0,
      held: 0,
      failed: 1,
      media: 0,
      mediaPendingDelete: 0,
      exports: 0,
    });
    expect(await deletionRow(deletionId)).toEqual(
      expect.objectContaining({ status: 'scheduled', executed: false, attempts: 1 }),
    );
    const [user] = await owner<{ status: string; deleted: boolean; email: string }[]>`
      SELECT status::text AS status, deleted_at IS NOT NULL AS deleted, email
        FROM users WHERE id = ${me}::uuid`;
    expect({ ...user }).toEqual(
      expect.objectContaining({ status: 'deletion_pending', deleted: false }),
    );
    expect(user!.email).toContain(`p0697.${run}.`);
    const [asset] = await owner<{ deleted: boolean }[]>`
      SELECT deleted_at IS NOT NULL AS deleted FROM media_assets WHERE id = ${image.id}::uuid`;
    expect(asset).toEqual({ deleted: false });
    expect(await headObject(media.targets.originals, image.key)).not.toBeNull();
    expect(await headObject(media.targets.variants, renditionKey)).not.toBeNull();
    const [evidence] = await owner<{ frozen_state: string | null; media_id: string | null }[]>`
      SELECT frozen_state, media_id::text AS media_id FROM report_evidence WHERE id = ${row!.id}::uuid`;
    expect({ ...evidence }).toEqual({ frozen_state: null, media_id: image.id });
  });

  test('a held member is skipped and counted; a deletion not yet due is left alone', async () => {
    const held = await dueMember();
    const image = await photo(held.userId);
    await owner`INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
                VALUES ('user', ${held.userId}::uuid, 'Synthetic hold', ${admin}::uuid,
                        now() + interval '30 days', 'pending_approval')`;
    const early = await dueMember(-24);

    const counts = await runErasure(worker, storage, {
      onlyIds: [held.deletionId, early.deletionId],
    });
    expect(counts).toEqual({
      executed: 0,
      held: 1,
      failed: 0,
      media: 0,
      mediaPendingDelete: 0,
      exports: 0,
    });
    expect(await deletionRow(held.deletionId)).toEqual(
      expect.objectContaining({ status: 'scheduled', held: true, held_count: 1 }),
    );
    expect(await deletionRow(early.deletionId)).toEqual(
      expect.objectContaining({ status: 'scheduled', held: false, held_count: 0 }),
    );
    expect(await headObject(media.targets.originals, image.key)).not.toBeNull();
    const [user] = await owner<{ status: string }[]>`
      SELECT status::text AS status FROM users WHERE id = ${held.userId}::uuid`;
    expect(user!.status).toBe('deletion_pending');
  });

  test('a failing object store leaves every row and records the attempt, with no member data', async () => {
    const failing = await dueMember();
    await archive(failing.userId);
    const unreachable: ExportStorage = {
      ok: true,
      target: { ...exportsOk.target, endpoint: 'http://127.0.0.1:9' },
    };
    const logger = recordingLogger();

    const counts = await runErasure(
      worker,
      { media, exports: unreachable },
      { onlyIds: [failing.deletionId], logger },
    );
    expect(counts).toEqual({
      executed: 0,
      held: 0,
      failed: 1,
      media: 0,
      mediaPendingDelete: 0,
      exports: 0,
    });
    const row = await deletionRow(failing.deletionId);
    expect(row).toEqual(expect.objectContaining({ status: 'scheduled', attempts: 1 }));
    expect(row!.error).not.toContain(failing.userId);
    expect(logger.lines.some((line) => line.message.includes('erasure failed'))).toBe(true);
    const [user] = await owner<{ status: string }[]>`
      SELECT status::text AS status FROM users WHERE id = ${failing.userId}::uuid`;
    expect(user!.status).toBe('deletion_pending');
  });

  // P-1086 (TRX-862; P-1082 #12): erasure.alert_after_attempts at its seeded 3.
  test('a deletion at its third failed attempt alerts once by its id, and is still tried on every run; one with fewer failures never alerts', async () => {
    const watcher = await testAdminHolding(worker.sql, ['jobs.read']);
    try {
      const stuck = await dueMember();
      const fresh = await dueMember();
      await archive(stuck.userId);
      await archive(fresh.userId);
      await owner`UPDATE account_deletions SET attempts = 1 WHERE id = ${stuck.deletionId}::uuid`;
      const unreachable: ExportStorage = {
        ok: true,
        target: { ...exportsOk.target, endpoint: 'http://127.0.0.1:9' },
      };
      const options = {
        onlyIds: [stuck.deletionId, fresh.deletionId],
        notifier: postgresFailureNotifier(worker),
      };
      // Run one: attempts 2 and 1, no alert yet.
      expect((await runErasure(worker, { media, exports: unreachable }, options)).failed).toBe(2);
      expect(await watcher.jobFailed('erasure.run', stuck.deletionId)).toBe(0);
      // Run two: attempts 3 and 2; the first alerts, the second does not.
      expect((await runErasure(worker, { media, exports: unreachable }, options)).failed).toBe(2);
      expect(await watcher.jobFailed('erasure.run', stuck.deletionId)).toBe(1);
      expect(await watcher.jobFailed('erasure.run', fresh.deletionId)).toBe(0);
      // Runs three and four on the stuck one: still tried (attempts 5), no second alert.
      const only = { ...options, onlyIds: [stuck.deletionId] };
      for (let n = 0; n < 2; n += 1) {
        expect((await runErasure(worker, { media, exports: unreachable }, only)).failed).toBe(1);
      }
      expect(await deletionRow(stuck.deletionId)).toEqual(
        expect.objectContaining({ status: 'scheduled', attempts: 5 }),
      );
      expect(await watcher.jobFailed('erasure.run', stuck.deletionId)).toBe(1);
    } finally {
      await watcher.remove();
    }
  });

  test('production is refused until the tombstone is ruled and counsel signs; elsewhere storage is required', async () => {
    const quiet = recordingLogger();
    const job = (appEnv: string, configured: boolean) =>
      createErasureRun({
        media: () => (configured ? media : { ok: false, missing: ['R2_BUCKET_ORIGINALS'] }),
        exports: () => (configured ? exportsOk : { ok: false, missing: ['R2_BUCKET_EXPORTS'] }),
        log: () => (configured ? logOk : { ok: false, missing: ['R2_BACKUPS_ACCESS_KEY_ID'] }),
        appEnv: () => appEnv,
      });
    const aborted = AbortSignal.abort();
    await expect(
      job('production', true).handle({}, { database: worker, logger: quiet, signal: aborted }),
    ).rejects.toBeInstanceOf(ErasureRefusedError);
    // A missing APP_ENV is refused like production (fail closed).
    await expect(
      job('', true).handle({}, { database: worker, logger: quiet, signal: aborted }),
    ).rejects.toBeInstanceOf(ErasureRefusedError);
    await expect(
      job('staging', false).handle({}, { database: worker, logger: quiet, signal: aborted }),
    ).rejects.toThrow(
      'erasure.run is not configured: set R2_BUCKET_ORIGINALS, R2_BUCKET_EXPORTS, R2_BACKUPS_ACCESS_KEY_ID',
    );
    // Local without storage: a warning, then a run (stopped at once here: the run is cancelled).
    // P-1336: the cancelled run erased no one; it counts profiles (deletions), not other rules.
    expect(
      await job('local', false).handle({}, { database: worker, logger: quiet, signal: aborted }),
    ).toEqual({ rows_affected: { profile: 0 } });
    expect(quiet.lines.some((line) => line.message.includes('objects skipped'))).toBe(true);
  });

  // P-1060 (TRX-836; 1MM-DB-06 §10.2): the erasure log outside the database.
  const loggedAt = async (id: string) =>
    (
      await owner<{ logged: boolean }[]>`
        SELECT erasure_logged_at IS NOT NULL AS logged FROM account_deletions WHERE id = ${id}::uuid`
    )[0]!.logged;
  const logEntriesFor = async (deletionId: string) =>
    (await listErasureLog(logOk.target)).entries.filter((e) => e.deletion_id === deletionId);

  test('P-1060: an executed erasure writes one log object, ids and time only, and sets erasure_logged_at', async () => {
    const { userId, deletionId } = await dueMember();
    const counts = await runErasure(worker, { ...storage, log: logOk }, { onlyIds: [deletionId] });
    expect(counts.executed).toBe(1);
    expect(await loggedAt(deletionId)).toBe(true);
    const entries = await logEntriesFor(deletionId);
    expect(entries).toHaveLength(1);
    const [entry] = entries;
    expect(Object.keys(entry!).sort()).toEqual(['deletion_id', 'executed_at', 'user_id']);
    expect(entry!.user_id).toBe(userId);
    const [row] = await owner<{ executed_at: Date }[]>`
      SELECT executed_at FROM account_deletions WHERE id = ${deletionId}::uuid`;
    expect(entry!.executed_at).toBe(row!.executed_at.toISOString());
    expect(await headObject(logOk.target, erasureLogKey(entry!))).not.toBeNull();

    // A second run writes nothing more.
    await runErasure(worker, { ...storage, log: logOk }, { onlyIds: [deletionId] });
    expect(await logEntriesFor(deletionId)).toHaveLength(1);
  });

  test('P-1060: a failed log write keeps the erasure, leaves erasure_logged_at NULL, and the next run writes it', async () => {
    const { userId, deletionId } = await dueMember();
    const unreachable: ErasureLogStorage = {
      ok: true,
      target: { ...target('backups'), endpoint: 'http://127.0.0.1:9' },
    };
    const logger = recordingLogger();
    const counts = await runErasure(
      worker,
      { ...storage, log: unreachable },
      { onlyIds: [deletionId], logger },
    );
    expect(counts).toEqual({
      executed: 1,
      held: 0,
      failed: 0,
      media: 0,
      mediaPendingDelete: 0,
      exports: 0,
    });
    expect(await deletionRow(deletionId)).toEqual(
      expect.objectContaining({ status: 'executed', executed: true }),
    );
    expect(await loggedAt(deletionId)).toBe(false);
    const failure = logger.lines.find((line) => line.message.includes('erasure log write failed'));
    expect(failure).toBeDefined();
    expect(JSON.stringify(failure)).not.toContain(userId);
    expect(await logEntriesFor(deletionId)).toHaveLength(0);

    // The next run catches up before it looks for due deletions.
    const next = await runErasure(worker, { ...storage, log: logOk }, { onlyIds: [deletionId] });
    expect(next.executed).toBe(0);
    expect(await loggedAt(deletionId)).toBe(true);
    expect(await logEntriesFor(deletionId)).toHaveLength(1);
  });

  test('P-1286: a lost lock stops the run before the next deletion, which stays scheduled for the retry', async () => {
    const { deletionId } = await dueMember();
    await expect(
      runErasure(worker, storage, {
        onlyIds: [deletionId],
        lockAlive: () => Promise.reject(new Error('lock lost')),
      }),
    ).rejects.toThrow('lock lost');
    const [row] = await owner<{ status: string }[]>`
      SELECT status::text AS status FROM account_deletions WHERE id = ${deletionId}::uuid`;
    expect(row?.status).toBe('scheduled');
    // With the lock held, the retry erases it.
    expect(
      (
        await runErasure(worker, storage, {
          onlyIds: [deletionId],
          lockAlive: () => Promise.resolve(),
        })
      ).executed,
    ).toBe(1);
  });
});
