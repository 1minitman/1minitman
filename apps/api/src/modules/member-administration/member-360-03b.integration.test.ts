import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  MEMBER_360_SECTIONS,
  MEMBER_360_TAB_SCHEMAS,
  MEMBER_360_TABS_03B,
  MEMBER_360_TIMELINE_KINDS,
  Member360Schema,
} from '@1minitman/contracts';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import { setMemberRoleForTest, withSharedTablesLock } from '@1minitman/db/test-support';
import {
  adminAuditLog,
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import postgres from 'postgres';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import {
  assertNoUnmaskedPii,
  createMember360Store,
  createMemberReveals,
  createRevealStore,
  createRowReveals,
  createRowRevealStore,
  MEMBER_PII_REVEAL_ACTION,
  MEMBER_PII_REVEAL_DENIED_ACTION,
  MEMBER_TAB_VIEW_ACTION,
  type PiiSubject,
} from './index';

// MOD-05-API-03b on PostgreSQL (plan §3.2 A10, §4.1, §4.3 rules 2, 3, 5–7; TRX-218): the tabs
// billing, safety, connections, notifications, support, data requests and the timeline; the
// overview's timeline; the phone's dial code; the denied-reveal audit. One member carries a
// synthetic row in every section; the values a Member 360 answer must never carry (rule 5) are
// seeded and searched for in every answer. Everything carries this run's id and is removed
// afterwards.

const url = process.env.ADMIN_DATABASE_URL;
// Clean-up only: append-only and billing rows go with the owner login, triggers off.
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const REASON = 'Safety escalation: checking the member record';
const ADMIN_IP = '203.0.113.19';

type Json = Record<string, unknown>;
interface Section {
  items: Json[];
  next_cursor: string | null;
}
interface TabBody {
  tab: string;
  sections: Record<string, Section>;
}

/**
 * Every string value of a parsed JSON answer with the key it sits under (P-0597). A contact's
 * phone is text, so a leak is a string; numbers (counts, confidences) and key names are not
 * member text.
 */
const jsonStrings = (value: unknown, key = ''): [string, string][] => {
  if (typeof value === 'string') return [[key, value]];
  if (Array.isArray(value)) return value.flatMap((inner) => jsonStrings(inner, key));
  if (value !== null && typeof value === 'object')
    return Object.entries(value as Record<string, unknown>).flatMap(([name, inner]) =>
      jsonStrings(inner, name),
    );
  return [];
};
// Generated text that four random digits can turn up in by chance: ids and timestamps are cut
// out of each value (a space, so the halves cannot join into new digits) before the tail check,
// and generated references and cursors are skipped by key.
const UUID_IN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const ISO_TIME_IN = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})?/g;
const GENERATED_KEYS = new Set(['public_ref', 'next_cursor']);
const withoutGenerated = (value: string) => value.replace(UUID_IN, ' ').replace(ISO_TIME_IN, ' ');

describe.skipIf(!url || !ownerUrl)('Member 360 tabs of MOD-05-API-03b on PostgreSQL', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const members: string[] = [];

  interface Who {
    adminId: string;
    sessionId: string;
    cookie: string;
  }
  let reader: Who;
  let billing: Who;
  let support: Who;
  let trust: Who;
  let privacy: Who;
  let wide: Who;
  let ghanaBilling: Who;
  let ghanaSupport: Who;
  let ghanaPrivacy: Who;
  let revealer: Who;
  let ghanaRevealer: Who;

  interface Member {
    id: string;
    email: string;
    phone: string;
    birthDate: string;
    firstName: string;
    lastName: string;
  }
  let nigerian: Member;
  let other: Member;

  /** The rows the tests address, and the raw values rule 5 (and rule 3) never let out. */
  const seeded = {
    deviceId: '',
    otherDeviceId: '',
    customerId: `cus_${run}${letters}WXYZ`,
    cardBrand: `Synthcard${letters}`,
    trustedName: `Trustedname${letters}`,
    // A fixed sentinel (P-0597): unique per member, so no run collides; the response is checked
    // value by value for it and for its last four digits.
    trustedPhone: '+2348099771717',
    checkinForms: [] as string[],
    chatText: `Chat message text ${run} ${letters}`,
    introText: `Intro message text ${run} ${letters}`,
    preview: `Conversation preview ${run} ${letters}`,
    dmNote: `Direct Spec note ${run} ${letters}`,
    reportDetails: `Report details ${run} ${letters}`,
    appealText: `Appeal text ${run} ${letters}`,
    escalationNotes: `Escalation notes ${run} ${letters}`,
    meetupTitle: `Meetup ${letters}`,
    groupDescription: `Group description ${run} ${letters}`,
    roomName: `daily-room-${run}-${letters}`,
    notificationParam: `Paramname${letters}`,
    notificationError: `Provider error ${run} ${letters}`,
    inboxParam: `Inboxparam${letters}`,
    exportKey: `exports/${run}-${letters}.zip`,
    deletionNote: `Deletion note ${run} ${letters}`,
    privacyNote: `Privacy note ${run} ${letters}`,
    disputeKey: `disputes/${run}-${letters}.pdf`,
    invoiceKey: `invoices/${run}-${letters}.pdf`,
    trialHash: new Uint8Array(randomBytes(32)),
    pushToken: `ExponentPushToken[${run}${letters}last]`,
  };

  const role = async (key: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({
          key: `mthreesixtyb_${key}_${letters}`,
          name: `Test ${key}`,
          description: 'MOD-05 03b test',
        })
        .returning({ id: adminRoles.id });
      for (const permissionKey of permissions) {
        await tx.insert(adminRolePermissions).values({ roleId: row!.id, permissionKey });
      }
      return row!.id;
    });
    roleIds.push(id);
    return id;
  };

  type Grant = { roleId: string; kind: 'global' | 'country' | 'city'; value: string | null };

  const makeAdmin = async (label: string, grants: Grant[]): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `${label}.${run}@1minit.com`,
          fullName: 'Synthetic Member Admin',
          displayName: label,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      const id = user!.id;
      for (const grant of grants) {
        await tx.insert(adminUserRoles).values({
          adminId: id,
          roleId: grant.roleId,
          scopeKind: grant.kind,
          scopeValue: grant.value,
        });
      }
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
      mfaFactorId: factor!.id,
      idleMinutes: 30,
    });
    await withAdminTx(database, (tx) =>
      tx
        .update(adminSessions)
        .set({ reauthAt: new Date() })
        .where(eq(adminSessions.id, issued.sessionId)),
    );
    admins.push(adminId);
    const cookie =
      sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0] ?? '';
    return { adminId, sessionId: issued.sessionId, cookie };
  };

  const global = (roleId: string): Grant => ({ roleId, kind: 'global', value: null });
  const ghana = (roleId: string): Grant => ({ roleId, kind: 'country', value: 'GH' });

  const makeMember = async (label: string): Promise<Member> => {
    const digits = String(Math.floor(Math.random() * 10_000_000)).padStart(7, '0');
    const member = {
      email: `m360b.${label}.${run}@example.test`,
      phone: `+234803${digits}`,
      birthDate: '1994-02-11',
      firstName: `Synthiab${letters}`,
      lastName: `Testersonb${letters}`,
    };
    const id = await withAdminTx(database, async (tx) => {
      const [user] = (await tx.execute(sql`
        INSERT INTO users (email, first_name, last_name, status, onboarding_step, country, created_at)
        VALUES (${member.email}, ${member.firstName}, ${member.lastName}, 'active', 10, 'NG',
                now() - interval '400 days')
        RETURNING id`)) as unknown as { id: string }[];
      await tx.execute(sql`
        INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention,
                              city_id, city_name, country)
        VALUES (${user!.id}::uuid, 'Synthetic', ${member.birthDate}::date, 'woman', 'men',
                'long_term', 1, 'Lagos', 'NG')`);
      await tx.execute(sql`
        INSERT INTO phone_numbers (user_id, e164, country, verified_at)
        VALUES (${user!.id}::uuid, ${member.phone}, 'NG', now())`);
      return user!.id;
    });
    members.push(id);
    return { id, ...member };
  };

  /** One synthetic row in every section of every 03b tab, for `nigerian`; `other` the counterpart. */
  const seedSections = async (m: Member, o: Member) => {
    const id = sql`${m.id}::uuid`;
    const oid = sql`${o.id}::uuid`;
    const [a, b] = [m.id, o.id].sort();
    await withAdminTx(database, async (tx) => {
      const one = async (query: ReturnType<typeof sql>) =>
        ((await tx.execute(query)) as unknown as { id: string }[])[0]!.id;
      // Billing.
      const sub = await one(sql`
        INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                   environment, status, current_period_start, current_period_end,
                                   lapsed_at, created_at)
        SELECT ${id}, 'premium', p.id, 'flutterwave', ${`sub-${run}`}, 'sandbox', 'lapsed',
               now() - interval '40 days', now() - interval '10 days', now() - interval '5 days',
               now() - interval '40 days'
          FROM prices p WHERE p.product_id = 2 ORDER BY p.version LIMIT 1
        RETURNING id`);
      await tx.execute(sql`
        INSERT INTO subscription_events (subscription_id, event, occurred_at, details)
        VALUES (${sub}::uuid, 'created', now() - interval '40 days', ${JSON.stringify({ raw: seeded.chatText })}::jsonb)`);
      const trx = await one(sql`
        INSERT INTO transactions (user_id, subscription_id, product_id, price_id, provider,
                                  provider_transaction_id, idempotency_key, kind, status,
                                  amount_usd_cents, payment_method, card_brand, card_last4, environment,
                                  charged_amount_minor, charged_currency)
        SELECT ${id}, ${sub}::uuid, 2, p.id, 'flutterwave', ${`trx-${run}`}, ${`idem-${run}`}, 'purchase',
               'succeeded', 1999, 'card', ${seeded.cardBrand}, '4242', 'sandbox', 1462500, 'NGN'
          FROM prices p WHERE p.product_id = 2 ORDER BY p.version LIMIT 1
        RETURNING id`);
      await tx.execute(sql`
        INSERT INTO invoices (user_id, transaction_id, number, line_description, subtotal_usd_cents,
                              credit_usd_cents, total_usd_cents, billed_via, pdf_storage_key)
        VALUES (${id}, ${trx}::uuid, ${`1MM-2026-R${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`},
                'Premium, one month', 1999, 0, 1999, 'flutterwave', ${seeded.invoiceKey})`);
      await tx.execute(sql`
        INSERT INTO refunds (transaction_id, amount_usd_cents, reason, initiated_by, status)
        VALUES (${trx}::uuid, 100, 'goodwill', 'system', 'succeeded')`);
      await tx.execute(sql`
        INSERT INTO disputes (transaction_id, provider_dispute_id, reason, amount_usd_cents,
                              evidence_pdf_storage_key)
        VALUES (${trx}::uuid, ${`dp-${run}`}, 'fraudulent', 1999, ${seeded.disputeKey})`);
      await tx.execute(sql`
        INSERT INTO trials (user_id, identity_key_hash, plan_code, provider, ends_at)
        VALUES (${id}, ${Buffer.from(seeded.trialHash)}, 'premium', 'flutterwave', now() + interval '7 days')`);
      await tx.execute(sql`
        INSERT INTO billing_credits (user_id, days, reason) VALUES (${id}, 7, 'goodwill')`);
      await tx.execute(sql`
        INSERT INTO lapse_choices (user_id, subscription_id, from_plan, to_role, hide_until, kept_media_ids)
        VALUES (${id}, ${sub}::uuid, 'premium', 'BASIC', now() + interval '30 days', '{}')`);
      await tx.execute(sql`
        INSERT INTO billing_customers (user_id, provider, provider_customer_id)
        VALUES (${id}, 'flutterwave', ${seeded.customerId})`);
      await tx.execute(sql`
        INSERT INTO usage_counters (user_id, metric, period_start, period_kind, count)
        VALUES (${id}, 'specs_viewed', current_date, 'day', 3)`);

      // Safety.
      const filed = await one(sql`
        INSERT INTO reports (reporter_id, reported_user_id, subject_type, context, reason_key,
                             details, severity, sla_due_at)
        VALUES (${id}, ${oid}, 'user', 'spec_profile', 'fake', ${seeded.reportDetails}, 2, now() + interval '1 day')
        RETURNING id`);
      const received = await one(sql`
        INSERT INTO reports (reporter_id, reported_user_id, subject_type, context, reason_key,
                             details, severity, sla_due_at)
        VALUES (${oid}, ${id}, 'user', 'spec_profile', 'fake', ${seeded.reportDetails}, 3, now() + interval '1 day')
        RETURNING id`);
      expect(filed).not.toBe(received);
      await tx.execute(sql`
        INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${id}, ${oid}, 'spec_profile')`);
      await tx.execute(sql`
        INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${oid}, ${id}, 'chat_actions')`);
      await tx.execute(sql`
        INSERT INTO hidden_profiles (user_id, hidden_user_id) VALUES (${oid}, ${id})`);
      await tx.execute(sql`
        INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, sla_due_at)
        VALUES ('report', ${id}, 'reports', ${received}::uuid, now() + interval '1 day')`);
      await tx.execute(sql`
        INSERT INTO moderation_actions (actor_kind, target_user_id, target_type, action, reason_code)
        VALUES ('system', ${id}, 'user', 'warn', 'spam')`);
      const live = await one(sql`
        INSERT INTO account_restrictions (user_id, kind, source, reason_code, ends_at)
        VALUES (${id}, 'restricted', 'moderator', 'spam', now() + interval '7 days') RETURNING id`);
      await tx.execute(sql`
        INSERT INTO account_restrictions (user_id, kind, source, reason_code, starts_at, ends_at,
                                          lifted_at, created_at)
        VALUES (${id}, 'restricted', 'moderator', 'spam', now() - interval '30 days',
                now() - interval '20 days', now() - interval '25 days', now() - interval '30 days')`);
      await tx.execute(sql`
        INSERT INTO appeals (user_id, restriction_id, text) VALUES (${id}, ${live}::uuid, ${seeded.appealText})`);
      await tx.execute(sql`
        INSERT INTO abuse_rule_hits (rule_id, user_id, surface, action_taken)
        SELECT r.id, ${id}, 'message', 'flag' FROM abuse_rules r ORDER BY r.id LIMIT 1`);
      await tx.execute(sql`
        INSERT INTO trust_signals (user_id, signal, weight) VALUES (${id}, 'verified', 1)`);
      await tx.execute(sql`
        INSERT INTO identity_links (user_id, linked_user_id, link_type, confidence)
        VALUES (${a}::uuid, ${b}::uuid, 'device', 0.8)`);
      await tx.execute(sql`
        INSERT INTO trusted_contacts (user_id, name, phone, relationship)
        VALUES (${id}, ${seeded.trustedName}, ${seeded.trustedPhone}, 'sister')`);

      // Connections.
      const match = await one(sql`
        INSERT INTO matches (user_a, user_b, kind, intro_expires_at)
        VALUES (${a}::uuid, ${b}::uuid, 'match', now() + interval '1 day') RETURNING id`);
      await tx.execute(sql`
        INSERT INTO intro_sessions (match_id, user_a, user_b, expires_at)
        VALUES (${match}::uuid, ${a}::uuid, ${b}::uuid, now() + interval '1 day')`);
      const conversation = await one(sql`
        INSERT INTO conversations (kind, user_a, user_b, match_id, state, last_message_at,
                                   last_message_preview, last_sender_id, message_count)
        VALUES ('match', ${a}::uuid, ${b}::uuid, ${match}::uuid, 'open', now(), ${seeded.preview}, ${id}, 2)
        RETURNING id`);
      await tx.execute(sql`
        INSERT INTO conversation_participants (conversation_id, user_id) VALUES (${conversation}::uuid, ${id})`);
      await tx.execute(sql`
        INSERT INTO messages (conversation_id, sender_id, body) VALUES (${conversation}::uuid, ${id}, ${seeded.chatText})`);
      await tx.execute(sql`
        INSERT INTO messages (conversation_id, sender_id, body) VALUES (${conversation}::uuid, ${oid}, ${seeded.introText})`);
      await tx.execute(sql`
        INSERT INTO dm_requests (conversation_id, sender_id, recipient_id, kind, note, expires_at)
        VALUES (${conversation}::uuid, ${id}, ${oid}, 'direct_spec', ${seeded.dmNote}, now() + interval '7 days')`);
      const group = await one(sql`
        INSERT INTO groups (owner_id, name, description, guidelines_accepted_at, topic)
        VALUES (${id}, 'Synthetic group', ${seeded.groupDescription}, now(), 'food') RETURNING id`);
      await tx.execute(sql`
        INSERT INTO group_members (group_id, user_id, role, status, joined_at)
        VALUES (${group}::uuid, ${id}, 'owner', 'active', now())`);
      const meetup = await one(sql`
        INSERT INTO meetups (kind, title, created_by, conversation_id, venue_id, starts_at, ends_at)
        SELECT 'date', ${seeded.meetupTitle}, ${id}, ${conversation}::uuid, v.id,
               now() + interval '1 day', now() + interval '1 day 2 hours'
          FROM venues v ORDER BY v.id LIMIT 1
        RETURNING id`);
      await tx.execute(sql`
        INSERT INTO meetup_rsvps (meetup_id, user_id, status) VALUES (${meetup}::uuid, ${id}, 'going')`);
      await tx.execute(sql`
        INSERT INTO calls (conversation_id, caller_id, callee_id, kind, daily_room_name)
        VALUES (${conversation}::uuid, ${id}, ${oid}, 'audio', ${seeded.roomName})`);
      await tx.execute(sql`
        INSERT INTO reactions (actor_id, target_id, kind, surface, client_reaction_id)
        VALUES (${id}, ${oid}, 'like', 'for_you', ${crypto.randomUUID()}::uuid),
               (${oid}, ${id}, 'like', 'for_you', ${crypto.randomUUID()}::uuid)`);
      await tx.execute(sql`
        INSERT INTO spotlight_rotations (user_id, week_start, turn_no, starts_at, ends_at)
        VALUES (${id}, date_trunc('week', now())::date, 1, now(), now() + interval '1 hour')`);
      await tx.execute(sql`
        INSERT INTO safety_checkins (meetup_id, user_id, due_at, respond_by, last_coarse_location)
        VALUES (${meetup}::uuid, ${id}, now() + interval '1 day', now() + interval '1 day 30 minutes',
                ST_SetSRID(ST_MakePoint(3.461234, 6.431234), 4326)::geography)`);
      await tx.execute(sql`
        INSERT INTO safety_escalations (user_id, kind, notes) VALUES (${id}, 'need_help', ${seeded.escalationNotes})`);
      const [location] = (await tx.execute(sql`
        SELECT last_coarse_location::text AS ewkb, ST_AsText(last_coarse_location::geometry) AS wkt,
               ST_AsGeoJSON(last_coarse_location) AS geojson
          FROM safety_checkins WHERE user_id = ${id}`)) as unknown as Record<string, string>[];
      seeded.checkinForms = [
        location!.ewkb!,
        location!.wkt!,
        location!.geojson!,
        '3.461234',
        '6.431234',
      ];

      // Notifications.
      await tx.execute(sql`
        INSERT INTO notification_preferences (user_id, category_key, channel, enabled)
        VALUES (${id}, 'likes', 'push', true)`);
      const [device] = (await tx.execute(sql`
        INSERT INTO devices (user_id, fingerprint_hash, platform, last_ip)
        VALUES (${id}, ${Buffer.from(randomBytes(32))}, 'android', '102.89.77.66'::inet)
        RETURNING id`)) as unknown as { id: string }[];
      seeded.deviceId = device!.id;
      const [foreign] = (await tx.execute(sql`
        INSERT INTO devices (user_id, fingerprint_hash, platform, last_ip)
        VALUES (${oid}, ${Buffer.from(randomBytes(32))}, 'ios', '102.89.66.55'::inet)
        RETURNING id`)) as unknown as { id: string }[];
      seeded.otherDeviceId = foreign!.id;
      await tx.execute(sql`
        INSERT INTO push_tokens (user_id, device_id, token, platform)
        VALUES (${id}, ${device!.id}::uuid, ${seeded.pushToken}, 'android')`);
      await tx.execute(
        sql`INSERT INTO user_settings (user_id, quiet_hours_enabled) VALUES (${id}, true)`,
      );
      await tx.execute(sql`
        INSERT INTO notifications (user_id, template_code, channel, locale, params, status, error)
        SELECT ${id}, t.code, 'push', 'en', ${JSON.stringify({ name: seeded.notificationParam, phone: m.phone })}::jsonb,
               'failed', ${seeded.notificationError}
          FROM notification_templates t ORDER BY t.code LIMIT 1`);
      await tx.execute(sql`
        INSERT INTO inbox_items (user_id, template_code, params, deep_link)
        SELECT ${id}, t.code, ${JSON.stringify({ name: seeded.inboxParam })}::jsonb, '/likes'
          FROM notification_templates t ORDER BY t.code LIMIT 1`);

      // Support.
      await tx.execute(sql`
        INSERT INTO support_tickets (user_id, contact_email, channel, subject)
        VALUES (${id}, ${m.email}, 'email', 'Cannot see my likes')`);
      await tx.execute(
        sql`INSERT INTO feedback (user_id, rating, text) VALUES (${id}, 4, 'Smooth')`,
      );
      await tx.execute(sql`
        INSERT INTO help_article_votes (article_id, user_id, helpful)
        SELECT h.id, ${id}, true FROM help_articles h ORDER BY h.id LIMIT 1`);

      // Data requests.
      await tx.execute(sql`
        INSERT INTO data_export_requests (user_id, status, storage_key, error, bytes)
        VALUES (${id}, 'building', ${seeded.exportKey}, 'none yet', 1024)`);
      await tx.execute(sql`
        INSERT INTO account_deletions (user_id, reasons, reason_note, requested_at, scheduled_for, source)
        VALUES (${id}, '{other}', ${seeded.deletionNote}, now(), now() + interval '14 days', 'admin_erase')`);
      await tx.execute(sql`
        INSERT INTO privacy_requests (user_id, contact_email, kind, due_at, notes, source)
        VALUES (${id}, ${m.email}, 'access', now() + interval '30 days', ${seeded.privacyNote}, 'admin')`);

      // Timeline: media (27, so the timeline pages) and a consent record.
      for (let i = 0; i < 27; i += 1) {
        await tx.execute(sql`
          INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, face_match,
                                    moderation_status, created_at)
          VALUES (${id}, 'photo', ${`media/${run}/${i}.jpg`}, 'image/jpeg', 2048, 'active', 'match',
                  'approved', now() - make_interval(hours => ${i + 1}::int))`);
      }
      await tx.execute(sql`
        INSERT INTO consent_records (user_id, kind, action, version, screen_code)
        VALUES (${id}, 'terms', 'granted', '0.9', 'C5')`);
    });
    // The suppression list: the admin API adds no suppression (its login holds no INSERT since
    // 0363, P-1359), so the rows are seeded as the owner.
    const owner = postgres(ownerUrl ?? '', { max: 1, onnotice: () => {} });
    await owner`
      INSERT INTO email_suppressions (email, reason)
      VALUES (${m.email}, 'manual'), (${o.email}, 'hard_bounce')`;
    await owner.end();
    // Grants and role history are written only by the entitlement service's definers (0115, MOD-10
    // rule 4), so the app logins may not insert them even in a fixture: the owner's helper does,
    // after the member's rows have committed (api-coordinator, 16 Dec 2026).
    await setMemberRoleForTest(
      m.id,
      {
        role: 'BASIC',
        grant: {
          source: 'admin_comp',
          plan: 'premium',
          endsAt: new Date(Date.now() + 30 * 86_400_000),
        },
      },
      ownerUrl,
    );
    for (let i = 0; i < 27; i += 1) {
      await setMemberRoleForTest(
        m.id,
        {
          role: 'BASIC',
          history: { reason: 'synthetic', createdAt: new Date(Date.now() - i * 60_000) },
        },
        ownerUrl,
      );
    }
  };

  const subject = (m: Member): PiiSubject => ({
    email: m.email,
    phone: m.phone,
    phoneDialCode: '+234',
    birthDate: m.birthDate,
    firstName: m.firstName,
    lastName: m.lastName,
    ips: ['102.89.77.66', '102.89.66.55', ADMIN_IP],
  });

  /** Raw values rule 5 (and rule 3 beyond `PiiSubject`) forbid, each in its printable forms. */
  const neverReturned = (): [string, string[]][] => {
    const bytes = (value: Uint8Array) => {
      const buffer = Buffer.from(value);
      return [buffer.toString('hex'), `\\x${buffer.toString('hex')}`, buffer.toString('base64')];
    };
    return [
      ['messages.body (chat text)', [seeded.chatText]],
      ['messages.body (intro text)', [seeded.introText]],
      ['conversations.last_message_preview', [seeded.preview]],
      ['dm_requests.note (Direct Spec note)', [seeded.dmNote]],
      ['trusted_contacts.phone', [seeded.trustedPhone, seeded.trustedPhone.slice(1)]],
      ['trusted_contacts.name', [seeded.trustedName]],
      ['safety_checkins.last_coarse_location', seeded.checkinForms],
      ['reports.details', [seeded.reportDetails]],
      ['appeals.text', [seeded.appealText]],
      ['safety_escalations.notes', [seeded.escalationNotes]],
      ['meetups.title', [seeded.meetupTitle]],
      ['groups.description', [seeded.groupDescription]],
      ['calls.daily_room_name', [seeded.roomName]],
      ['transactions.card_brand', [seeded.cardBrand]],
      ['billing_customers.provider_customer_id', [seeded.customerId]],
      ['trials.identity_key_hash', bytes(seeded.trialHash)],
      ['notifications.params', [seeded.notificationParam]],
      ['notifications.error', [seeded.notificationError]],
      ['inbox_items.params', [seeded.inboxParam]],
      ['data_export_requests.storage_key', [seeded.exportKey]],
      ['disputes.evidence_pdf_storage_key', [seeded.disputeKey]],
      ['invoices.pdf_storage_key', [seeded.invoiceKey]],
      ['push_tokens.token', [seeded.pushToken]],
    ];
  };

  const leaks = (body: string) =>
    neverReturned()
      .filter(([, forms]) => forms.some((form) => form.length >= 5 && body.includes(form)))
      .map(([label]) => label);

  /** Only for an admin without `cases.read`: the members behind blocks and identity links. */
  const identities = (body: string) => body.includes(other.id);

  const get = (who: Who, path: string) =>
    app.request(`/admin/v1${path}`, {
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': ADMIN_IP,
        'user-agent': 'member-360-03b-test',
      },
    });

  const tabBody = async (who: Who, tab: string, query = '') => {
    const res = await get(who, `/members/${nigerian.id}/${tab}${query}`);
    expect({ tab, status: res.status }).toEqual({ tab, status: 200 });
    const text = await res.text();
    return { text, body: JSON.parse(text) as TabBody };
  };

  const reveal = (who: Who, memberId: string, body: unknown) =>
    app.request(`/admin/v1/members/${memberId}/pii/reveal`, {
      method: 'POST',
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': ADMIN_IP,
        'content-type': 'application/json',
        'user-agent': 'member-360-03b-test',
      },
      body: JSON.stringify(body),
    });

  const auditRows = (adminId: string, action: string, targetId?: string) =>
    database.db
      .select()
      .from(adminAuditLog)
      .where(
        and(
          eq(adminAuditLog.adminId, adminId),
          eq(adminAuditLog.action, action),
          ...(targetId ? [eq(adminAuditLog.targetId, targetId)] : []),
        ),
      );

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    const usersRead = await role('read', ['users.read']);
    reader = await makeAdmin('m360b-reader', [global(usersRead)]);
    billing = await makeAdmin('m360b-billing', [
      global(await role('billing', ['users.read', 'billing.read'])),
    ]);
    support = await makeAdmin('m360b-support', [
      global(await role('support', ['users.read', 'support.tickets'])),
    ]);
    trust = await makeAdmin('m360b-trust', [
      global(await role('trust', ['users.read', 'cases.read'])),
    ]);
    privacy = await makeAdmin('m360b-privacy', [
      global(await role('privacy', ['users.read', 'privacy.requests'])),
    ]);
    wide = await makeAdmin('m360b-wide', [
      global(
        await role('wide', [
          'users.read',
          'billing.read',
          'support.tickets',
          'cases.read',
          'privacy.requests',
          'audit.read',
        ]),
      ),
    ]);
    // `users.read` everywhere, the tab's own permission in Ghana only.
    ghanaBilling = await makeAdmin('m360b-gh-billing', [
      global(usersRead),
      ghana(await role('ghbilling', ['billing.read'])),
    ]);
    ghanaSupport = await makeAdmin('m360b-gh-support', [
      global(usersRead),
      ghana(await role('ghsupport', ['support.tickets'])),
    ]);
    ghanaPrivacy = await makeAdmin('m360b-gh-privacy', [
      global(usersRead),
      ghana(await role('ghprivacy', ['privacy.requests'])),
    ]);
    revealer = await makeAdmin('m360b-revealer', [
      global(await role('pii', ['users.read', 'users.pii.read'])),
    ]);
    ghanaRevealer = await makeAdmin('m360b-gh-revealer', [
      ghana(await role('ghpii', ['users.read', 'users.pii.read'])),
    ]);
    nigerian = await makeMember('ng');
    other = await makeMember('other');
    await seedSections(nigerian, other);
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe },
        memberAdmin: { reveals: createMemberReveals({ store: createRevealStore(database) }) },
        member360: {
          reads: createMember360Store(database),
          rowReveals: createRowReveals({ store: createRowRevealStore(database) }),
        },
      },
    });
  }, 90_000);

  afterAll(async () => {
    const owner = postgres(ownerUrl ?? '', { max: 1, onnotice: () => {} });
    if (members.length > 0) {
      // Billing rows restrict the member's delete and some tables are append-only: they go first,
      // with the owner login and the triggers off.
      await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        const trx = tx`SELECT id FROM transactions WHERE user_id = ANY(${members}::uuid[])`;
        await tx`DELETE FROM disputes WHERE transaction_id IN (${trx})`;
        await tx`DELETE FROM refunds WHERE transaction_id IN (${trx})`;
        await tx`DELETE FROM invoices WHERE user_id = ANY(${members}::uuid[])`;
        await tx`DELETE FROM billing_customers WHERE user_id = ANY(${members}::uuid[])`;
        await tx`DELETE FROM trials WHERE user_id = ANY(${members}::uuid[])`;
        await tx`DELETE FROM lapse_choices WHERE user_id = ANY(${members}::uuid[])`;
        await tx`DELETE FROM subscription_events WHERE subscription_id IN (SELECT id FROM subscriptions WHERE user_id = ANY(${members}::uuid[]))`;
        await tx`DELETE FROM transactions WHERE user_id = ANY(${members}::uuid[])`;
        await tx`DELETE FROM subscriptions WHERE user_id = ANY(${members}::uuid[])`;
        await tx`DELETE FROM role_history WHERE user_id = ANY(${members}::uuid[])`;
        await tx`DELETE FROM consent_records WHERE user_id = ANY(${members}::uuid[])`;
        await tx`DELETE FROM safety_checkins WHERE user_id = ANY(${members}::uuid[])`;
        await tx`DELETE FROM meetups WHERE created_by = ANY(${members}::uuid[])`;
        await tx`DELETE FROM group_members WHERE user_id = ANY(${members}::uuid[])`;
        await tx`DELETE FROM groups WHERE owner_id = ANY(${members}::uuid[])`;
        await tx`DELETE FROM email_suppressions WHERE email = ANY(${[nigerian?.email ?? '', other?.email ?? '']})`;
        await tx`DELETE FROM moderation_actions WHERE target_user_id = ANY(${members}::uuid[])`;
        await tx`DELETE FROM abuse_rule_hits WHERE user_id = ANY(${members}::uuid[])`;
        await tx`DELETE FROM trust_signals WHERE user_id = ANY(${members}::uuid[])`;
        await tx`DELETE FROM help_article_votes WHERE user_id = ANY(${members}::uuid[])`;
        await tx`DELETE FROM feedback WHERE user_id = ANY(${members}::uuid[])`;
        await tx`DELETE FROM support_tickets WHERE user_id = ANY(${members}::uuid[])`;
        await tx`DELETE FROM privacy_requests WHERE user_id = ANY(${members}::uuid[])`;
        await tx`DELETE FROM moderation_cases WHERE subject_user_id = ANY(${members}::uuid[])`;
        await tx`DELETE FROM reports WHERE reported_user_id = ANY(${members}::uuid[]) OR reporter_id = ANY(${members}::uuid[])`;
      });
    }
    await owner.end();
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          if (members.length > 0) {
            const ids = sql.join(
              members.map((id) => sql`${id}::uuid`),
              sql`, `,
            );
            await tx.execute(sql`DELETE FROM users WHERE id IN (${ids})`);
          }
          if (admins.length > 0) {
            await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, admins));
            await tx
              .update(adminSessions)
              .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
              .where(and(inArray(adminSessions.adminId, admins), isNull(adminSessions.revokedAt)));
          }
          if (roleIds.length > 0) {
            await tx
              .delete(adminRolePermissions)
              .where(inArray(adminRolePermissions.roleId, roleIds));
            await tx.delete(adminRoles).where(inArray(adminRoles.id, roleIds));
          }
        }),
      url,
    );
    await database.close();
  });

  test('every 03b tab: each section carries the seeded rows, masked, in its strict schema', async () => {
    for (const tab of MEMBER_360_TABS_03B) {
      const { text, body } = await tabBody(wide, tab);
      const parsed = MEMBER_360_TAB_SCHEMAS[tab].safeParse(body);
      expect({ tab, issues: parsed.success ? [] : parsed.error.issues }).toEqual({
        tab,
        issues: [],
      });
      expect(body.tab).toBe(tab);
      // P-1464 (TRX-1239): the legal holds section is left out without `privacy.legal_holds`,
      // which this admin does not hold (member-360-privacy.integration.test.ts reads it).
      expect(Object.keys(body.sections).sort()).toEqual(
        MEMBER_360_SECTIONS[tab].filter((name) => name !== 'legal_holds').sort(),
      );
      expect(body.sections).not.toHaveProperty('legal_holds');
      for (const [name, section] of Object.entries(body.sections)) {
        expect({ tab, name, seeded: section.items.length > 0 }).toEqual({
          tab,
          name,
          seeded: true,
        });
      }
      assertNoUnmaskedPii(body, subject(nigerian));
      expect({ tab, leaks: leaks(text) }).toEqual({ tab, leaks: [] });
    }
  });

  test('the masked and counted fields read as the tabs declare them', async () => {
    const billingTab = (await tabBody(billing, 'billing')).body.sections;
    expect(billingTab.customers!.items[0]).toMatchObject({ customer_id_last4: 'WXYZ' });
    expect(billingTab.transactions!.items[0]).toMatchObject({ amount_usd_cents: 1999 });
    // P-1331 (TRX-030, GAP-STD15-02): the charged amount pre-formatted beside its columns.
    expect(billingTab.transactions!.items[0]).toMatchObject({
      charged_amount_minor: 1462500,
      charged_currency: 'NGN',
      charged_display: '14,625.00 NGN',
    });
    expect(billingTab.transactions!.items[0]).not.toHaveProperty('card_last4');
    expect(billingTab.lapse_choices!.items[0]).toMatchObject({ kept_media: 0 });
    const safety = (await tabBody(wide, 'safety')).body.sections;
    expect(safety.trusted_contacts!.items).toEqual([{ count: 1 }]);
    expect(safety.hidden_counts!.items).toEqual([{ hidden_by: 1, hiding: 0 }]);
    expect(safety.reports_filed!.items).toHaveLength(1);
    expect(safety.reports_received!.items).toHaveLength(1);
    expect(safety.restrictions!.items).toHaveLength(2);
    expect(safety.checkins!.items[0]).not.toHaveProperty('last_coarse_location');
    const connections = (await tabBody(reader, 'connections')).body.sections;
    expect(connections.matches!.items[0]).toMatchObject({ other_user_id: other.id });
    expect(connections.dm_requests!.items[0]).toMatchObject({ direction: 'sent' });
    expect(connections.calls!.items[0]).toMatchObject({ direction: 'outgoing' });
    expect(
      connections.reaction_counts!.items.map((row) => [row.direction, row.kind, row.count]),
    ).toEqual([
      ['given', 'like', 1],
      ['received', 'like', 1],
    ]);
    expect(connections.conversations!.items[0]).not.toHaveProperty('last_message_preview');
    const notifications = (await tabBody(reader, 'notifications')).body.sections;
    expect(notifications.push_tokens!.items[0]).toMatchObject({
      token_last4: seeded.pushToken.slice(-4),
    });
    expect(Object.keys(notifications.log!.items[0]!)).not.toContain('params');
    expect(notifications.inbox!.items).toEqual([{ total: 1, unread: 1 }]);
    expect(notifications.settings!.items[0]).toMatchObject({ quiet_hours_enabled: true });
    const supportTab = (await tabBody(support, 'support')).body.sections;
    expect(supportTab.tickets!.items[0]).toMatchObject({ contact_email: 'm***@e***.test' });
  });

  test('email suppressions: the member’s address matched through users, and no users column in the answer', async () => {
    const { text, body } = await tabBody(reader, 'notifications', '?section=email_suppressions');
    const [stored] = (await database.db.execute(sql`
      SELECT id::text AS id, reason,
             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
        FROM email_suppressions WHERE email = ${nigerian.email}`)) as unknown as Json[];
    // Exactly the suppression's own row: its id (not the member's), reason and time.
    expect(body.sections.email_suppressions!.items).toEqual([stored!]);
    expect(stored!.id).not.toBe(nigerian.id);
    // No users column: not the address (even masked), the names, the status or the member id.
    for (const value of [
      nigerian.email,
      'm***@e***.test',
      nigerian.firstName,
      nigerian.lastName,
      nigerian.id,
      '"email"',
      '"first_name"',
      '"last_name"',
      '"status"',
      '"country"',
    ])
      expect({ value, found: text.includes(value) }).toEqual({ value, found: false });
    assertNoUnmaskedPii(body, subject(nigerian));
    // Another member's suppression never shows.
    const whole = (await tabBody(reader, 'notifications')).body.sections.email_suppressions!;
    expect(whole.items).toHaveLength(1);
  });

  test('a 03b section pages on its own: role_history in pages of 25, newest first', async () => {
    const first = (await tabBody(billing, 'billing', '?section=role_history')).body;
    expect(Object.keys(first.sections)).toEqual(['role_history']);
    const page1 = first.sections.role_history!;
    expect(page1.items).toHaveLength(25);
    const second = (
      await tabBody(
        billing,
        'billing',
        `?section=role_history&cursor=${encodeURIComponent(page1.next_cursor!)}`,
      )
    ).body;
    expect(MEMBER_360_TAB_SCHEMAS.billing.safeParse(second).success).toBe(true);
    const page2 = second.sections.role_history!;
    expect(page2.items).toHaveLength(2);
    expect(page2.next_cursor).toBeNull();
    const rows = [...page1.items, ...page2.items];
    expect(new Set(rows.map((row) => row.id)).size).toBe(27);
    const created = rows.map((row) => row.created_at as string);
    expect(created).toEqual([...created].sort().reverse());
  });

  test('tab permissions: billing needs billing.read and support needs support.tickets (403)', async () => {
    const noBilling = await get(reader, `/members/${nigerian.id}/billing`);
    expect(noBilling.status).toBe(403);
    expect(await noBilling.json()).toMatchObject({
      reason: 'permission',
      permission: 'billing.read',
    });
    const noSupport = await get(reader, `/members/${nigerian.id}/support`);
    expect(noSupport.status).toBe(403);
    expect(await noSupport.json()).toMatchObject({
      reason: 'permission',
      permission: 'support.tickets',
    });
    expect((await get(billing, `/members/${nigerian.id}/billing`)).status).toBe(200);
    expect((await get(support, `/members/${nigerian.id}/support`)).status).toBe(200);
  });

  test("scope follows the tab's own permission: billing.read or support.tickets in another country is 404", async () => {
    for (const [who, tab] of [
      [ghanaBilling, 'billing'],
      [ghanaSupport, 'support'],
    ] as const) {
      const res = await get(who, `/members/${nigerian.id}/${tab}`);
      expect({ tab, status: res.status }).toEqual({ tab, status: 404 });
      // Their global users.read still opens the member's other tabs.
      expect((await get(who, `/members/${nigerian.id}/connections`)).status).toBe(200);
    }
    expect(await auditRows(ghanaBilling.adminId, MEMBER_TAB_VIEW_ACTION, nigerian.id)).toHaveLength(
      0,
    );
    expect((await get(revealer, `/members/${crypto.randomUUID()}/safety`)).status).toBe(404);
  });

  test('billing and safety each write exactly one member.tab.view; the other 03b tabs write none', async () => {
    const count = async () =>
      (await auditRows(wide.adminId, MEMBER_TAB_VIEW_ACTION, nigerian.id)).length;
    const before = await count();
    // Data requests writes its own row since P-1042 (below).
    for (const tab of MEMBER_360_TABS_03B.filter(
      (name) => !['billing', 'safety', 'data-requests'].includes(name),
    )) {
      await tabBody(wide, tab);
    }
    expect(await count()).toBe(before);
    await tabBody(wide, 'billing');
    await tabBody(wide, 'safety');
    const rows = (await auditRows(wide.adminId, MEMBER_TAB_VIEW_ACTION, nigerian.id)).sort(
      (x, y) => x.id - y.id,
    );
    expect(rows.length - before).toBe(2);
    expect(rows.slice(-2).map((row) => [row.permissionKey, row.after])).toEqual([
      ['billing.read', { tab: 'billing' }],
      ['users.read', { tab: 'safety' }],
    ]);
  });

  test('safety blocks: the other member only with cases.read; counts for everyone', async () => {
    const withCases = (await tabBody(trust, 'safety')).body.sections;
    expect(withCases.block_counts!.items).toEqual([
      { blocked: 1, blocked_by: 1, identities_shown: true },
    ]);
    expect(withCases.blocks!.items.map((row) => [row.direction, row.other_user_id]).sort()).toEqual(
      [
        ['blocked', other.id],
        ['blocked_by', other.id],
      ],
    );
    expect(withCases.identity_links!.items[0]).toMatchObject({ other_user_id: other.id });
    const { text, body } = await tabBody(reader, 'safety');
    expect(body.sections.block_counts!.items).toEqual([
      { blocked: 1, blocked_by: 1, identities_shown: false },
    ]);
    expect(body.sections.blocks).toEqual({ items: [], next_cursor: null });
    expect(body.sections.identity_links!.items[0]).toMatchObject({ other_user_id: null });
    expect(identities(text)).toBe(false);
  });

  test('trusted contacts are never present, to any role: a count only', async () => {
    const phone = seeded.trustedPhone;
    const tail = phone.slice(-4);
    for (const [role, who] of [
      ['reader', reader],
      ['trust', trust],
      ['wide', wide],
    ] as const) {
      const { text, body } = await tabBody(who, 'safety');
      expect(body.sections.trusted_contacts!.items).toEqual([{ count: 1 }]);
      for (const value of [seeded.trustedName, phone, phone.slice(1), 'sister'])
        expect(text).not.toContain(value);
      // P-0597: every string of the parsed answer; the full phone anywhere, the last four digits
      // once ids and timestamps are cut out, and never in a generated reference or cursor.
      const leaks = jsonStrings(body).filter(
        ([key, value]) =>
          value.includes(phone.slice(1)) ||
          (!GENERATED_KEYS.has(key) && withoutGenerated(value).includes(tail)),
      );
      expect({ role, leaks }).toEqual({ role, leaks: [] });
    }
  });

  test('data requests: the full rows with privacy.requests, state and dates only with users.read', async () => {
    const full = (await tabBody(privacy, 'data-requests')).body.sections;
    expect(full.exports!.items[0]!.detail).toMatchObject({ bytes: 1024, error: 'none yet' });
    expect(full.deletions!.items[0]!.detail).toMatchObject({
      reason_note: seeded.deletionNote,
      source: 'admin_erase',
    });
    // P-1406: the member's objects still listed for deletion, read live (none here).
    expect(full.deletions!.items[0]!.objects_pending).toBe(0);
    expect(full.privacy_requests!.items[0]!.detail).toMatchObject({
      notes: seeded.privacyNote,
      contact_email: 'm***@e***.test',
      evidence_count: 0,
    });
    for (const who of [reader, ghanaPrivacy]) {
      const { text, body } = await tabBody(who, 'data-requests');
      for (const name of ['exports', 'deletions', 'privacy_requests']) {
        expect(body.sections[name]!.items[0]).toMatchObject({ detail: null });
        expect(body.sections[name]!.items[0]).toHaveProperty('status');
      }
      // P-1406: a count, not personal data: users.read sees it too.
      expect(body.sections.deletions!.items[0]).toHaveProperty('objects_pending', 0);
      expect(text).not.toContain(seeded.deletionNote);
      expect(text).not.toContain(seeded.privacyNote);
      assertNoUnmaskedPii(body, subject(nigerian));
    }
  });

  test('P-1042: data requests write exactly one member.tab.view; the privacy.requests detail needs a fresh step-up', async () => {
    const stale = await makeAdmin('m360b-stale-privacy', [
      global(await role('staleprivacy', ['users.read', 'privacy.requests'])),
    ]);
    // The session's last factor check is a day old: users.read still opens the tab, the
    // `requires_reauth` privacy.requests no longer clears its detail (rule 1).
    const setReauth = (at: Date) =>
      withAdminTx(database, (tx) =>
        tx.update(adminSessions).set({ reauthAt: at }).where(eq(adminSessions.id, stale.sessionId)),
      );
    await setReauth(new Date(Date.now() - 86_400_000));
    const count = async () =>
      (await auditRows(stale.adminId, MEMBER_TAB_VIEW_ACTION, nigerian.id)).length;
    const before = await count();
    const { text, body } = await tabBody(stale, 'data-requests');
    for (const name of ['exports', 'deletions', 'privacy_requests']) {
      expect({ name, item: body.sections[name]!.items[0] }).toMatchObject({
        name,
        item: { detail: null },
      });
    }
    expect(text).not.toContain(seeded.deletionNote);
    expect(text).not.toContain(seeded.privacyNote);
    // Stepped up again, the same admin sees the whole rows.
    await setReauth(new Date());
    const full = (await tabBody(stale, 'data-requests')).body.sections;
    expect(full.privacy_requests!.items[0]!.detail).toMatchObject({ notes: seeded.privacyNote });
    // Each opening writes one row under the tab's own permission, whatever the detail.
    const rows = (await auditRows(stale.adminId, MEMBER_TAB_VIEW_ACTION, nigerian.id)).sort(
      (x, y) => x.id - y.id,
    );
    expect(rows.length - before).toBe(2);
    expect(rows.slice(-2).map((row) => [row.permissionKey, row.targetType, row.after])).toEqual([
      ['users.read', 'users', { tab: 'data-requests' }],
      ['users.read', 'users', { tab: 'data-requests' }],
    ]);
  });

  test('timeline: typed items newest first, paged, kinds from the provisional list, by permission', async () => {
    // An admin action on the member for the audit.read holder to see.
    expect(
      (await reveal(revealer, nigerian.id, { fields: ['email'], reason: REASON })).status,
    ).toBe(200);
    const first = (await tabBody(wide, 'timeline')).body.sections.items!;
    expect(first.items).toHaveLength(25);
    const second = (
      await tabBody(
        wide,
        'timeline',
        `?section=items&cursor=${encodeURIComponent(first.next_cursor!)}`,
      )
    ).body.sections.items!;
    const all = [...first.items, ...second.items];
    expect(
      MEMBER_360_TAB_SCHEMAS.timeline.safeParse({ tab: 'timeline', sections: { items: second } })
        .success,
    ).toBe(true);
    const at = all.map((item) => item.at as string);
    expect(at).toEqual([...at].sort().reverse());
    expect(new Set(all.map((item) => JSON.stringify([item.kind, item.ref]))).size).toBe(all.length);
    const kinds = new Set(all.map((item) => item.kind as string));
    for (const kind of kinds) expect(MEMBER_360_TIMELINE_KINDS).toContain(kind as never);
    expect([...kinds].sort()).toEqual(
      [
        'admin_action',
        'appeal_submitted',
        'consent_changed',
        'media_uploaded',
        'report_filed',
        'report_received',
        'restriction_created',
        'restriction_lifted',
        'signed_up',
        'subscription_ended',
        'subscription_started',
      ].sort(),
    );
    expect(all.find((item) => item.kind === 'signed_up')).toEqual({
      at: expect.any(String),
      kind: 'signed_up',
      ref: { table: 'users', id: nigerian.id },
    });
    // No look at the member is an item: member.view and member.tab.view rows exist for it.
    const actions = all.filter((item) => item.kind === 'admin_action');
    expect(actions).toHaveLength(1);
    // users.read alone: no billing item, no admin action.
    const narrow = (await tabBody(reader, 'timeline', '?section=items')).body.sections.items!;
    const narrowAll = [...narrow.items];
    let cursor = narrow.next_cursor;
    while (cursor) {
      const page = (
        await tabBody(reader, 'timeline', `?section=items&cursor=${encodeURIComponent(cursor)}`)
      ).body.sections.items!;
      narrowAll.push(...page.items);
      cursor = page.next_cursor;
    }
    const narrowKinds = new Set(narrowAll.map((item) => item.kind));
    for (const kind of ['subscription_started', 'subscription_ended', 'admin_action'])
      expect(narrowKinds.has(kind)).toBe(false);
    expect(narrowAll.length).toBe(all.length - 3);
    assertNoUnmaskedPii(all, subject(nigerian));
    expect(leaks(JSON.stringify(all))).toEqual([]);
  });

  test('the overview shows the timeline’s first N items (admin.member360_overview_items)', async () => {
    const res = await get(wide, `/members/${nigerian.id}`);
    expect(res.status).toBe(200);
    const overview = Member360Schema.parse(await res.json()).overview;
    expect(overview.timeline_limit).toBe(10);
    const timeline = (await tabBody(wide, 'timeline')).body.sections.items!;
    expect(overview.timeline).toEqual(timeline.items.slice(0, 10) as never);
    const narrow = Member360Schema.parse(
      await (await get(reader, `/members/${nigerian.id}`)).json(),
    );
    expect(narrow.overview.timeline.some((item) => item.kind === 'admin_action')).toBe(false);
  });

  test('rule 5: no answer carries chat, intro or DM text, a preview, a Direct Spec note, a trusted contact or a check-in location', async () => {
    const paths = [
      `/members/${nigerian.id}`,
      ...MEMBER_360_TABS_03B.map((tab) => `/members/${nigerian.id}/${tab}`),
    ];
    for (const who of [reader, wide, billing, support]) {
      for (const path of paths) {
        const res = await get(who, path);
        if (res.status === 403) continue;
        expect({ path, status: res.status }).toEqual({ path, status: 200 });
        const text = await res.text();
        expect({ path, leaks: leaks(text) }).toEqual({ path, leaks: [] });
        assertNoUnmaskedPii(JSON.parse(text), subject(nigerian));
        // A blocker's identity reaches only a holder of cases.read.
        if (who !== wide && path.endsWith('/safety')) expect(identities(text)).toBe(false);
      }
    }
    // The search is real: the values are in the database.
    // As the owner: the admin login may not read message bodies, notes or contacts (0080, rule 5).
    const asOwner = postgres(ownerUrl ?? '', { max: 1, onnotice: () => {} });
    const [stored] = await asOwner<Record<string, string>[]>`
      SELECT (SELECT body FROM messages WHERE sender_id = ${nigerian.id}::uuid LIMIT 1) AS chat,
             (SELECT note FROM dm_requests WHERE sender_id = ${nigerian.id}::uuid) AS note,
             (SELECT phone FROM trusted_contacts WHERE user_id = ${nigerian.id}::uuid) AS phone,
             (SELECT last_message_preview FROM conversations WHERE last_sender_id = ${nigerian.id}::uuid) AS preview`;
    await asOwner.end();
    expect(stored).toEqual({
      chat: seeded.chatText,
      note: seeded.dmNote,
      phone: seeded.trustedPhone,
      preview: seeded.preview,
    });
  });

  test('the verification phone reads +234 *** *** and its last four digits (countries.dial_code)', async () => {
    const { body } = await tabBody(reader, 'verification');
    expect(body.sections.phones!.items[0]!.phone).toBe(`+234 *** *** ${nigerian.phone.slice(-4)}`);
    assertNoUnmaskedPii(body, subject(nigerian));
  });

  test('a denied reveal writes one member.pii.reveal.denied row, no reveal row, no value, and the same 404', async () => {
    const asked = { fields: ['email', 'phone'], reason: REASON };
    const unknown = crypto.randomUUID();
    const answers = [
      // Unknown member, global grant.
      await reveal(revealer, unknown, asked),
      // Out of scope: users.pii.read in Ghana only.
      await reveal(ghanaRevealer, nigerian.id, asked),
      // Another member's row.
      await reveal(revealer, nigerian.id, {
        target: { device_id: seeded.otherDeviceId },
        fields: ['last_ip'],
        reason: REASON,
      }),
    ];
    const bodies: Json[] = [];
    for (const res of answers) {
      expect(res.status).toBe(404);
      const { request_id: _requestId, ...body } = (await res.json()) as Json;
      bodies.push(body);
    }
    expect(bodies[1]).toEqual(bodies[0]!);
    expect(bodies[2]).toEqual(bodies[0]!);
    const denied = async (who: Who, target: string) =>
      (await auditRows(who.adminId, MEMBER_PII_REVEAL_DENIED_ACTION, target)).sort(
        (x, y) => x.id - y.id,
      );
    const notFound = await denied(revealer, unknown);
    expect(notFound.map((row) => row.after)).toEqual([
      { requested: ['email', 'phone'], cause: 'not_found' },
    ]);
    const outOfScope = await denied(ghanaRevealer, nigerian.id);
    expect(outOfScope.map((row) => row.after)).toEqual([
      { requested: ['email', 'phone'], cause: 'out_of_scope' },
    ]);
    const foreignRow = await denied(revealer, nigerian.id);
    expect(foreignRow.map((row) => row.after)).toEqual([
      { requested: ['last_ip'], cause: 'not_found', device_id: seeded.otherDeviceId },
    ]);
    for (const row of [...notFound, ...outOfScope, ...foreignRow]) {
      expect(row).toMatchObject({
        permissionKey: 'users.pii.read',
        reason: REASON,
        targetType: 'users',
        before: null,
      });
      assertNoUnmaskedPii({ ...row, ip: null }, subject(nigerian));
      expect(JSON.stringify(row)).not.toContain('102.89.66.55');
    }
    expect(await auditRows(revealer.adminId, MEMBER_PII_REVEAL_ACTION, unknown)).toHaveLength(0);
    expect(await auditRows(ghanaRevealer.adminId, MEMBER_PII_REVEAL_ACTION)).toHaveLength(0);
  });

  // GAP-MOD14-55 (P-0641): a member's ticket on channel `safety` reaches the support tab only for an
  // admin whose `cases.read` covers it by the support inbox's rule (global or the member's country;
  // a city grant covers none).
  test('support tab: a safety ticket only with cases.read covering the member', async () => {
    const owner = postgres(ownerUrl ?? '', { max: 1, onnotice: () => {} });
    try {
      const [ticket] = await owner<{ ref: string }[]>`
        INSERT INTO support_tickets (user_id, channel, subject, status)
        VALUES (${nigerian.id}::uuid, 'safety', 'Safety report', 'pending_agent')
        RETURNING public_ref AS ref`;
      const supportRole = await role('sfsupport', ['users.read', 'support.tickets']);
      const casesRole = await role('sfcases', ['cases.read']);
      const cityCases = await makeAdmin('m360b-city-cases', [
        global(supportRole),
        { roleId: casesRole, kind: 'city', value: '1' },
      ]);
      const ngCases = await makeAdmin('m360b-ng-cases', [
        global(supportRole),
        { roleId: casesRole, kind: 'country', value: 'NG' },
      ]);
      const ghCases = await makeAdmin('m360b-gh-cases', [global(supportRole), ghana(casesRole)]);
      const refs = async (who: Who) => {
        const { text, body } = await tabBody(who, 'support');
        const items = (body.sections.tickets as unknown as { items: { public_ref: string }[] })
          .items;
        return { listed: items.some((t) => t.public_ref === ticket!.ref), text };
      };
      for (const who of [support, cityCases, ghCases]) {
        const seen = await refs(who);
        expect(seen.listed).toBe(false);
        expect(seen.text).not.toContain(ticket!.ref);
      }
      for (const who of [wide, ngCases]) expect((await refs(who)).listed).toBe(true);
      // The other tickets are listed for everyone, as before.
      const { body } = await tabBody(support, 'support');
      expect(
        (body.sections.tickets as unknown as { items: { channel: string }[] }).items.some(
          (t) => t.channel === 'email',
        ),
      ).toBe(true);
      await owner`DELETE FROM support_tickets WHERE public_ref = ${ticket!.ref}`;
    } finally {
      await owner.end();
    }
  });
  // P-1404 (TRX-1179): each part reads the admin's scopes on its own transaction, never on a second
  // connection of the same pool: on a pool of one connection every read completes. Before, the
  // scope read waited for a connection its own transaction held, for as long as that transaction
  // lived (the control: the race below times out).
  test('every part reads the scopes on its own transaction: one connection is enough', async () => {
    const one = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 1 });
    try {
      const base = testAppDeps();
      const single = createApp({
        ...base,
        surfaces: {
          ...base.surfaces,
          auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
          adminAccess: { readMe: access.readMe },
          memberAdmin: { reveals: createMemberReveals({ store: createRevealStore(database) }) },
          member360: {
            reads: createMember360Store(one),
            rowReveals: createRowReveals({ store: createRowRevealStore(database) }),
          },
        },
      });
      for (const part of ['', '/timeline', '/support', '/safety', '/billing', '/data-requests']) {
        const res = await Promise.race([
          single.request(`/admin/v1/members/${nigerian.id}${part}`, {
            headers: {
              cookie: wide.cookie,
              'cf-connecting-ip': ADMIN_IP,
              'user-agent': 'member-360-03b-test',
            },
          }),
          new Promise<'waiting'>((resolve) => setTimeout(() => resolve('waiting'), 10_000)),
        ]);
        expect({ part, status: res === 'waiting' ? res : res.status }).toEqual({
          part,
          status: 200,
        });
      }
    } finally {
      await one.close();
    }
  }, 90_000);
});
