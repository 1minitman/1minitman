import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  MEMBER_360_SECTIONS,
  MEMBER_360_TAB_SCHEMAS,
  MEMBER_360_TABS_03A,
  Member360Schema,
  type Member360Tab,
} from '@1minitman/contracts';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import { insertFaceTemplateFixture, withSharedTablesLock } from '@1minitman/db/test-support';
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
import { createAdminAccess, withAuditedAdminTx, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { createVariantSigner } from '../member-profile';
import {
  ageOn,
  assertNoUnmaskedPii,
  AUDITED_TABS,
  createMember360Store,
  createMemberReveals,
  createRevealStore,
  createRowReveals,
  createRowRevealStore,
  MEMBER_TAB_VIEW_ACTION,
  MEMBER_VIEW_ACTION,
  type PiiSubject,
} from './index';
import {
  endPlacementForTest,
  placeMemberForTest,
} from '../member-identity/member-location.test-support';

// MOD-05-API-03a on PostgreSQL: `GET /admin/v1/members/{id}` and the 03a tabs (plan §4.1; rules
// 2, 3, 5–7) and the row-level reveal. One member carries a synthetic row in every section; the
// values a Member 360 answer must never carry are seeded and searched for in every answer.
// Members, admins and roles carry this run's id and are removed afterwards.

const url = process.env.ADMIN_DATABASE_URL;
// Clean-up only: `consent_records` is append-only, so its rows go with the owner login and the
// triggers off for the statement (as onboarding.integration.test.ts does).
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const REASON = 'Safety escalation: checking the member devices';
const ADMIN_IP = '203.0.113.9';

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
 * Whether `body` shows `form`. A bare decimal coordinate ("6.5244") counts only where no digit
 * comes right before it: inside a longer number it is not a coordinate, and Member 360's
 * timestamps carry microseconds, so "…T14:22:13.379212Z" would otherwise read as the longitude
 * 3.3792 (P-0796: a false leak once in a full run, never a location). A coordinate written out
 * ("6.5244", "POINT(3.3792 6.5244)", "[3.3792,6.5244]", "lat":6.52441) is still found; every
 * other form is a plain substring, as before.
 */
export const showsForm = (body: string, form: string): boolean => {
  if (!/^-?\d+\.\d+$/.test(form)) return body.includes(form);
  return new RegExp(`(?<![0-9])${form.replace('.', '\\.')}`).test(body);
};

describe('the leak check (P-0796)', () => {
  test('a coordinate written out is a leak; the same digits inside a timestamp or longer number are not', () => {
    for (const shown of [
      'POINT(3.3792 6.5244)',
      '{"type":"Point","coordinates":[3.3792,6.5244]}',
      '{"lat":6.52441,"lng":3.37921}',
      'near 6.5244 north',
      '-6.5244',
    ]) {
      expect({ shown, leak: showsForm(shown, '6.5244') || showsForm(shown, '3.3792') }).toEqual({
        shown,
        leak: true,
      });
    }
    for (const innocent of [
      '"created_at":"2026-12-21T14:22:13.379212Z"',
      '"created_at":"2026-12-21T14:22:16.524412Z"',
      'id 1773.3792',
      '106.52440',
    ]) {
      expect({
        innocent,
        leak: showsForm(innocent, '6.5244') || showsForm(innocent, '3.3792'),
      }).toEqual({ innocent, leak: false });
    }
    // Every other form is matched as before.
    expect(showsForm('…POINT(3.3792 6.5244)…', 'POINT(3.3792 6.5244)')).toBe(true);
    expect(showsForm('christian', 'christian')).toBe(true);
  });
});

describe.skipIf(!url || !ownerUrl)('Member 360 on PostgreSQL (MOD-05-API-03a)', () => {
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
  let auditor: Who;
  let revealer: Who;
  let ghana: Who;
  /** users.read everywhere, audit.read only in Ghana (review of #396). */
  let mixedAuditor: Who;
  /** users.read and users.pii.read, both only in Ghana. */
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
  let ghanaian: Member;
  let erased: Member;
  let other: Member;

  /** The rows of `nigerian` the tests address, and the raw values never to be returned. */
  const seeded = {
    deviceId: '',
    otherDeviceId: '',
    consentId: '',
    otherConsentId: '',
    deviceIp: '102.89.34.56',
    consentIp: '198.51.100.23',
    resetIp: '198.51.100.77',
    loginIp: '198.51.100.88',
    userAgent:
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
    sessionIps: Array.from({ length: 27 }, (_, i) => `192.0.2.${i + 1}`),
    oauthEmail: '',
    providerSub: '',
    passwordHash: '',
    pushToken: '',
    livenessRef: '',
    storageKeys: [] as string[],
    templateRef: new Uint8Array(randomBytes(48)),
    fingerprint: new Uint8Array(randomBytes(32)),
    locationForms: [] as string[],
  };

  const role = async (key: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({
          key: `mthreesixty_${key}_${letters}`,
          name: `Test ${key}`,
          description: 'MOD-05 test',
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

  const makeAdmin = async (
    label: string,
    roleId: string,
    scope: { kind: 'global' | 'country' | 'city'; value: string | null } = {
      kind: 'global',
      value: null,
    },
  ): Promise<Who> => {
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
      await tx
        .insert(adminUserRoles)
        .values({ adminId: id, roleId, scopeKind: scope.kind, scopeValue: scope.value });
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

  const makeMember = async (
    label: string,
    country: string,
    cityId: number,
    status = 'active',
  ): Promise<Member> => {
    const digits = String(Math.floor(Math.random() * 10_000_000)).padStart(7, '0');
    const member = {
      email: `m360.${label}.${run}@example.test`,
      phone: `+234803${digits}`,
      birthDate: '1995-06-15',
      firstName: `Synthia${letters}`,
      lastName: `Testerson${letters}`,
    };
    const id = await withAdminTx(database, async (tx) => {
      const [user] = (await tx.execute(sql`
        INSERT INTO users (email, first_name, last_name, status, onboarding_step,
                           deleted_at, plan)
        VALUES (${member.email}, ${member.firstName}, ${member.lastName}, ${status}::account_status_t,
                10, ${status === 'deleted' ? sql`now()` : sql`NULL`}, 'premium')
        RETURNING id`)) as unknown as { id: string }[];
      await tx.execute(sql`
        INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention,
                              city_id, city_name, country, location, location_source)
        VALUES (${user!.id}::uuid, 'Synthetic', ${member.birthDate}::date, 'woman', 'men',
                'long_term', ${cityId}, 'Lagos', ${country},
                ST_SetSRID(ST_MakePoint(3.3792, 6.5244), 4326)::geography, 'gps')`);
      await tx.execute(sql`
        INSERT INTO phone_numbers (user_id, e164, country, verified_at)
        VALUES (${user!.id}::uuid, ${member.phone}, 'NG', now())`);
      return user!.id;
    });
    // P-0952: the country is set by the location write, as a real member's is.
    await placeMemberForTest(id, country, cityId, { latitude: 6.5244, longitude: 3.3792 });
    members.push(id);
    return { id, ...member };
  };

  /** One synthetic row in every section of every 03a tab, for `nigerian`. */
  const seedSections = async (m: Member) => {
    const id = sql`${m.id}::uuid`;
    seeded.oauthEmail = `oauth.${run}@example.test`;
    seeded.providerSub = `google-sub-${run}-${letters}`;
    seeded.passwordHash = `$argon2id$v=19$m=65536,t=3,p=4$${run}${letters}$synthetichashvalue`;
    seeded.pushToken = `ExponentPushToken[${run}${letters}tokn]`;
    seeded.livenessRef = `liveness-session-${run}-${letters}`;
    seeded.storageKeys = [
      `media/quarantine/${run}-main.jpg`,
      `media/quarantine/${run}-old.jpg`,
      `media/voice/${run}.opus`,
    ];
    await withAdminTx(database, async (tx) => {
      // Profile.
      await tx.execute(sql`
        INSERT INTO nickname_history (user_id, nickname, used_from, used_to, held_until)
        VALUES (${id}, 'Formerly', now() - interval '60 days', now() - interval '30 days', now() + interval '60 days')`);
      await tx.execute(
        sql`INSERT INTO profile_languages (user_id, language_code, position) VALUES (${id}, 'en', 0)`,
      );
      await tx.execute(sql`
        INSERT INTO profile_vibes (user_id, vibe_tag_id) SELECT ${id}, id FROM vibe_tags ORDER BY id LIMIT 1`);
      await tx.execute(sql`
        INSERT INTO profile_answers (user_id, option_id, set_key)
        SELECT ${id}, o.id, o.set_key FROM options o
         WHERE (o.set_key, o.key) IN (('faith', 'christian'), ('drink', 'social_weekends'))`);
      await tx.execute(sql`INSERT INTO partner_preferences (user_id) VALUES (${id})`);
      await tx.execute(sql`
        INSERT INTO partner_preference_sections (user_id, set_key, is_dealbreaker) VALUES (${id}, 'faith', true)`);
      await tx.execute(sql`
        INSERT INTO partner_preference_options (user_id, option_id, set_key)
        SELECT ${id}, o.id, o.set_key FROM options o
         WHERE (o.set_key, o.key) IN (('faith', 'muslim'), ('drink', 'doesnt_drink'))`);
      await tx.execute(
        sql`INSERT INTO international_countries (user_id, country) VALUES (${id}, 'GH')`,
      );
      await tx.execute(sql`INSERT INTO user_settings (user_id) VALUES (${id})`);
      // Media: a main photo in its slot, an older photo out of every slot, a voice note.
      const [main] = (await tx.execute(sql`
        INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, face_match,
                                  face_match_score, face_count, moderation_status, moderation_labels,
                                  ai_generated_score)
        VALUES (${id}, 'photo', ${seeded.storageKeys[0]}, 'image/jpeg', 2048, 'active', 'match', 0.9876,
                1, 'approved', '{"nudity": 0.01}', 0.0123)
        RETURNING id`)) as unknown as { id: string }[];
      await tx.execute(sql`
        INSERT INTO profile_media (user_id, media_id, kind, position, is_main)
        VALUES (${id}, ${main!.id}::uuid, 'photo', 1, true)`);
      await tx.execute(sql`
        INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, deleted_at,
                                  purge_after)
        VALUES (${id}, 'photo', ${seeded.storageKeys[1]}, 'image/jpeg', 1024, 'deleted', now(),
                now() + interval '30 days')`);
      const [voice] = (await tx.execute(sql`
        INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, duration_ms, status,
                                  face_match, moderation_status)
        VALUES (${id}, 'voice_prompt', ${seeded.storageKeys[2]}, 'audio/ogg', 4096, 5000, 'active',
                'not_required', 'approved')
        RETURNING id`)) as unknown as { id: string }[];
      // GAP-MOD05-14 (P-0674): processed renditions in the variants layout for the main photo and
      // the voice note; the photo out of every slot names its quarantine key, which is never signed.
      await tx.execute(sql`
        UPDATE media_assets SET variants = jsonb_build_object('review', jsonb_build_object(
          'key', 'u/' || ${id}::text || '/' || ${main!.id}::text || '/review.jpg', 'mime', 'image/jpeg'))
         WHERE id = ${main!.id}::uuid`);
      await tx.execute(sql`
        UPDATE media_assets SET variants = jsonb_build_object('review', jsonb_build_object(
          'key', 'u/' || ${id}::text || '/' || ${voice!.id}::text || '/review.ogg', 'mime', 'audio/ogg'))
         WHERE id = ${voice!.id}::uuid`);
      await tx.execute(sql`
        UPDATE media_assets SET variants = jsonb_build_object('review', jsonb_build_object(
          'key', ${seeded.storageKeys[1]}::text, 'mime', 'image/jpeg'))
         WHERE user_id = ${id}::uuid AND status = 'deleted'`);
      // Prompts: a text answer, a voice answer, a removed answer.
      await tx.execute(sql`
        INSERT INTO prompt_answers (user_id, prompt_id, position, kind, text_answer, moderation_status)
        SELECT ${id}, p.id, 1, 'text', 'Jollof on a Sunday', 'approved' FROM prompts p WHERE p.key = 'win_me_over'`);
      await tx.execute(sql`
        INSERT INTO prompt_answers (user_id, prompt_id, position, kind, media_id, voice_duration_ms,
                                    transcript)
        SELECT ${id}, p.id, 2, 'voice', ${voice!.id}::uuid, 5000, 'I love long walks'
          FROM prompts p WHERE p.key = 'green_flag'`);
      await tx.execute(sql`
        INSERT INTO prompt_answers (user_id, prompt_id, position, kind, text_answer, removed_at,
                                    removed_by_kind, removed_reason_code)
        SELECT ${id}, p.id, 3, 'text', 'A removed answer', now(), 'admin', 'contact_details'
          FROM prompts p WHERE p.key = 'weekends'`);
      // Verification.
      const [badge] = (await tx.execute(sql`
        INSERT INTO badge_applications (user_id) VALUES (${id}) RETURNING id`)) as unknown as {
        id: string;
      }[];
      await tx.execute(sql`
        INSERT INTO verification_records (user_id, kind, vendor, vendor_ref, result, score,
                                          badge_application_id)
        VALUES (${id}, 'phone', 'termii', ${`vendor-ref-${run}`}, 'pass', 0.95, ${badge!.id}::uuid)`);
      await tx.execute(sql`
        INSERT INTO liveness_sessions (user_id, vendor, vendor_session_id, attempt_no, status)
        VALUES (${id}, 'aws_rekognition', ${seeded.livenessRef}, 1, 'pass')`);
      await insertFaceTemplateFixture(tx, {
        userId: m.id,
        vendor: 'aws_rekognition',
        sealedRef: seeded.templateRef,
        fingerprint: seeded.fingerprint,
      });
      await tx.execute(sql`
        INSERT INTO carrier_checks (user_id, phone_number_id, vendor, trigger, result, next_check_due_at)
        SELECT ${id}, n.id, 'carrier_vendor', 'manual', 'clear', now() + interval '90 days'
          FROM phone_numbers n WHERE n.user_id = ${id}`);
      await tx.execute(sql`
        INSERT INTO safety_briefing_acks (user_id, briefing_version, cards_viewed, expires_at)
        VALUES (${id}, 'v1', '{1,2,3,4}', now() + interval '6 months')`);
      await tx.execute(sql`
        INSERT INTO upgrade_progress (user_id, flow, step) VALUES (${id}, 'premium', 'lifestyle')`);
      await tx.execute(sql`
        INSERT INTO pending_actions (user_id, kind, target_user_id, gate)
        VALUES (${id}, 'like', ${other.id}::uuid, 'premium')`);
      // Devices and sessions.
      const [device] = (await tx.execute(sql`
        INSERT INTO devices (user_id, fingerprint_hash, platform, model, last_ip, last_city)
        VALUES (${id}, ${Buffer.from(randomBytes(32))}, 'android', 'Pixel 8', ${seeded.deviceIp}::inet, 'Lagos')
        RETURNING id`)) as unknown as { id: string }[];
      seeded.deviceId = device!.id;
      for (const [i, ip] of seeded.sessionIps.entries()) {
        await tx.execute(sql`
          INSERT INTO sessions (user_id, device_id, auth_method, created_at, absolute_expires_at, ip, client_kind)
          VALUES (${id}, ${device!.id}::uuid, 'password', now() - make_interval(mins => ${i}::int),
                  now() + interval '30 days', ${ip}::inet, ${i === 0 ? 'web' : 'app'})`);
      }
      await tx.execute(sql`
        INSERT INTO login_attempts (user_id, identifier_hash, method, success, failure_reason, ip)
        VALUES (${id}, ${Buffer.from(randomBytes(32))}, 'password', false, 'invalid_credentials',
                ${seeded.loginIp}::inet)`);
      await tx.execute(sql`
        INSERT INTO new_device_challenges (user_id, device_id) VALUES (${id}, ${device!.id}::uuid)`);
      await tx.execute(sql`
        INSERT INTO account_lockouts (subject_kind, subject_hash, user_id, reason, locked_until)
        VALUES ('account', ${Buffer.from(randomBytes(32))}, ${id}, 'wrong_password', now() + interval '15 minutes')`);
      await tx.execute(sql`
        INSERT INTO password_resets (user_id, requested_ip) VALUES (${id}, ${seeded.resetIp}::inet)`);
      await tx.execute(sql`
        INSERT INTO oauth_identities (user_id, provider, provider_sub, provider_email)
        VALUES (${id}, 'google', ${seeded.providerSub}, ${seeded.oauthEmail})`);
      await tx.execute(sql`
        INSERT INTO password_credentials (user_id, password_hash) VALUES (${id}, ${seeded.passwordHash})`);
      await tx.execute(sql`
        INSERT INTO push_tokens (user_id, device_id, token, platform)
        VALUES (${id}, ${device!.id}::uuid, ${seeded.pushToken}, 'android')`);
      // Consents: terms with an address and a user agent, then faith.
      const [consent] = (await tx.execute(sql`
        INSERT INTO consent_records (user_id, kind, action, document_id, version, screen_code, ip,
                                     user_agent)
        SELECT ${id}, 'terms', 'granted', d.id, '0.9', 'C5', ${seeded.consentIp}::inet, ${seeded.userAgent}
          FROM (SELECT (SELECT id FROM legal_documents WHERE kind = 'terms' LIMIT 1) AS id) d
        RETURNING id`)) as unknown as { id: string }[];
      seeded.consentId = consent!.id;
      await tx.execute(sql`
        INSERT INTO consent_records (user_id, kind, action, version, screen_code)
        VALUES (${id}, 'faith', 'granted', '1.0', 'P3')`);
      // Overview: a live restriction, an open report and an open case.
      await tx.execute(sql`
        INSERT INTO account_restrictions (user_id, kind, source, reason_code, ends_at)
        VALUES (${id}, 'restricted', 'moderator', 'spam', now() + interval '7 days')`);
      const [report] = (await tx.execute(sql`
        INSERT INTO reports (reported_user_id, subject_type, context, reason_key, severity, sla_due_at)
        VALUES (${id}, 'user', 'spec_profile', 'fake', 3, now() + interval '1 day')
        RETURNING id`)) as unknown as { id: string }[];
      await tx.execute(sql`
        INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, sla_due_at)
        VALUES ('report', ${id}, 'reports', ${report!.id}::uuid, now() + interval '1 day')`);
      // Another member's device and consent record, for the row-level reveal's 404.
      const [foreign] = (await tx.execute(sql`
        INSERT INTO devices (user_id, fingerprint_hash, platform, last_ip)
        VALUES (${other.id}::uuid, ${Buffer.from(randomBytes(32))}, 'ios', '102.89.99.99'::inet)
        RETURNING id`)) as unknown as { id: string }[];
      seeded.otherDeviceId = foreign!.id;
      const [foreignConsent] = (await tx.execute(sql`
        INSERT INTO consent_records (user_id, kind, action, version, screen_code, ip)
        VALUES (${other.id}::uuid, 'terms', 'granted', '0.9', 'C5', '198.51.100.99'::inet)
        RETURNING id`)) as unknown as { id: string }[];
      seeded.otherConsentId = foreignConsent!.id;
      const [location] = (await tx.execute(sql`
        SELECT location::text AS ewkb, ST_AsText(location::geometry) AS wkt,
               ST_AsGeoJSON(location) AS geojson
          FROM profiles WHERE user_id = ${id}`)) as unknown as Record<string, string>[];
      seeded.locationForms = [
        location!.ewkb!,
        location!.wkt!,
        location!.geojson!,
        '6.5244',
        '3.3792',
      ];
    });
  };

  const subject = (m: Member): PiiSubject => ({
    email: m.email,
    phone: m.phone,
    phoneDialCode: '+234',
    birthDate: m.birthDate,
    firstName: m.firstName,
    lastName: m.lastName,
    ips: [
      seeded.deviceIp,
      seeded.consentIp,
      seeded.resetIp,
      seeded.loginIp,
      ...seeded.sessionIps,
      ADMIN_IP,
    ],
  });

  /** Raw values rule 5 (and rule 3 beyond `PiiSubject`) forbid, each in its printable forms. */
  const neverReturned = (): [string, string[]][] => {
    const bytes = (value: Uint8Array) => {
      const buffer = Buffer.from(value);
      return [buffer.toString('hex'), `\\x${buffer.toString('hex')}`, buffer.toString('base64')];
    };
    return [
      ['a sensitive option value (faith)', ['christian', 'muslim', 'opt.faith.']],
      ['profiles.location', seeded.locationForms],
      ['the sealed face template reference', bytes(seeded.templateRef)],
      ['face_templates.dedupe_fingerprint', bytes(seeded.fingerprint)],
      ['liveness_sessions.vendor_session_id', [seeded.livenessRef]],
      ['password_credentials.password_hash', [seeded.passwordHash, '$argon2id$']],
      ['push_tokens.token', [seeded.pushToken]],
      ['media_assets.storage_key', seeded.storageKeys],
      ['oauth_identities.provider_sub', [seeded.providerSub]],
      ['oauth_identities.provider_email', [seeded.oauthEmail]],
      ['consent_records.user_agent', [seeded.userAgent]],
      ['verification_records.vendor_ref', [`vendor-ref-${run}`]],
    ];
  };

  const leaks = (body: string) =>
    neverReturned()
      .filter(([, forms]) => forms.some((form) => form.length >= 5 && showsForm(body, form)))
      .map(([label]) => label);

  const get = (who: Who, path: string) =>
    app.request(`/admin/v1${path}`, {
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': ADMIN_IP,
        'user-agent': 'member-360-test',
      },
    });

  const reveal = (who: Who, memberId: string, body: unknown) =>
    app.request(`/admin/v1/members/${memberId}/pii/reveal`, {
      method: 'POST',
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': ADMIN_IP,
        'content-type': 'application/json',
        'user-agent': 'member-360-test',
      },
      body: JSON.stringify(body),
    });

  const problem = async (res: Response) => ((await res.json()) as { reason: string }).reason;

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

  /** P-0407's signer over a storage that records each presign (GAP-MOD05-14, P-0674). */
  const presigned: { bucket: string; key: string; seconds?: number }[] = [];
  const signer = createVariantSigner({
    storage: {
      presignDownload: (ref, options = {}) => {
        presigned.push({ bucket: ref.bucket, key: ref.key, seconds: options.expiresInSeconds });
        return {
          url: `https://variants.test/${presigned.length}?X-Amz-Expires=${options.expiresInSeconds}`,
          expiresAt: new Date(Date.now() + (options.expiresInSeconds ?? 0) * 1000),
        };
      },
    },
    // A member-side key longer than the console may hold: the admin audience caps it at 300.
    ttlSeconds: () => Promise.resolve(3600),
  });

  const wire = () => {
    const base = testAppDeps();
    return createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe },
        memberAdmin: { reveals: createMemberReveals({ store: createRevealStore(database) }) },
        member360: {
          reads: createMember360Store(database, { signer }),
          rowReveals: createRowReveals({ store: createRowRevealStore(database) }),
        },
      },
    });
  };

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    reader = await makeAdmin('m360-reader', await role('read', ['users.read']));
    auditor = await makeAdmin('m360-auditor', await role('audit', ['users.read', 'audit.read']));
    revealer = await makeAdmin(
      'm360-revealer',
      await role('pii', ['users.read', 'users.pii.read']),
    );
    ghana = await makeAdmin('m360-ghana', await role('gh', ['users.read', 'audit.read']), {
      kind: 'country',
      value: 'GH',
    });
    mixedAuditor = await makeAdmin('m360-mixed', await role('mixedread', ['users.read']));
    const ghanaAudit = await role('ghaudit', ['audit.read']);
    await withAdminTx(database, (tx) =>
      tx.insert(adminUserRoles).values({
        adminId: mixedAuditor.adminId,
        roleId: ghanaAudit,
        scopeKind: 'country',
        scopeValue: 'GH',
      }),
    );
    ghanaRevealer = await makeAdmin(
      'm360-gh-pii',
      await role('ghpii', ['users.read', 'users.pii.read']),
      { kind: 'country', value: 'GH' },
    );
    // Seeded cities: 1 Lagos (NG), 3 Accra (GH).
    nigerian = await makeMember('ng', 'NG', 1);
    ghanaian = await makeMember('gh', 'GH', 3);
    erased = await makeMember('erased', 'NG', 1, 'deleted');
    other = await makeMember('other', 'NG', 1);
    await seedSections(nigerian);
    app = wire();
  }, 60_000);

  afterAll(async () => {
    const owner = postgres(ownerUrl ?? '', { max: 1, onnotice: () => {} });
    if (members.length > 0) {
      await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM consent_records WHERE user_id = ANY(${members}::uuid[])`;
      });
    }
    await owner.end();
    // A cascading delete of users takes the shared-tables lock (test-env.ts).
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          if (members.length > 0) {
            const ids = sql.join(
              members.map((id) => sql`${id}::uuid`),
              sql`, `,
            );
            // A user report keeps its row (SET NULL) but needs its subject, so it goes first.
            await tx.execute(sql`DELETE FROM moderation_cases WHERE subject_user_id IN (${ids})`);
            await tx.execute(sql`DELETE FROM reports WHERE reported_user_id IN (${ids})`);
            await tx.execute(sql`DELETE FROM login_attempts WHERE user_id IN (${ids})`);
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
    // P-0952: last, once the file's members are gone.
    await endPlacementForTest();
  });

  test('GET /members/{id}: the header and overview, masked, and exactly one member.view', async () => {
    const before = (await auditRows(reader.adminId, MEMBER_VIEW_ACTION, nigerian.id)).length;
    const res = await get(reader, `/members/${nigerian.id}`);
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = Member360Schema.parse(JSON.parse(text));
    expect(body.header).toMatchObject({
      id: nigerian.id,
      nickname: 'Synthetic',
      age: ageOn(nigerian.birthDate, new Date()),
      city_name: 'Lagos',
      country: 'NG',
      plan: 'premium',
      status: 'active',
      has_photo: true,
    });
    // A live restriction, and the cached plan (premium) differs from the computed one (free).
    expect(body.header.banners.map((banner) => banner.kind)).toEqual(['restricted', 'role_drift']);
    expect(body.header.role_drift).toMatchObject({ cached_plan: 'premium', computed_plan: 'free' });
    expect(body.overview.summary.email).toBe(`m***@e***.test`);
    expect(body.overview.summary.first_name).toBe('S***');
    expect(body.overview).toMatchObject({ open_reports: 1, open_cases: 1, timeline_limit: 10 });
    // MOD-05-API-03b: the timeline's first items (signed up, restriction, report, media, consents).
    expect(body.overview.timeline.length).toBeGreaterThan(0);
    expect(body.overview.timeline.length).toBeLessThanOrEqual(10);
    expect(body.overview.restrictions).toHaveLength(1);
    expect(body.overview.restrictions[0]).toMatchObject({
      kind: 'restricted',
      reason_code: 'spam',
    });
    assertNoUnmaskedPii(body, subject(nigerian));
    expect(leaks(text)).toEqual([]);
    const rows = await auditRows(reader.adminId, MEMBER_VIEW_ACTION, nigerian.id);
    expect(rows.length - before).toBe(1);
    expect(rows.at(-1)).toMatchObject({
      permissionKey: 'users.read',
      targetType: 'users',
      before: null,
      after: null,
    });
  });

  test('GET /members/{id}: out of scope, unknown or erased is 404, and nothing is audited', async () => {
    expect((await get(ghana, `/members/${ghanaian.id}`)).status).toBe(200);
    const outside = await get(ghana, `/members/${nigerian.id}`);
    expect(outside.status).toBe(404);
    expect(await problem(outside)).toBe('not_found');
    expect((await get(reader, `/members/${crypto.randomUUID()}`)).status).toBe(404);
    expect((await get(reader, `/members/${erased.id}`)).status).toBe(404);
    expect(await auditRows(ghana.adminId, MEMBER_VIEW_ACTION, nigerian.id)).toHaveLength(0);
    expect(await auditRows(reader.adminId, MEMBER_VIEW_ACTION, erased.id)).toHaveLength(0);
    expect(await auditRows(ghana.adminId, MEMBER_VIEW_ACTION, ghanaian.id)).toHaveLength(1);
  });

  test('every 03a tab: each section carries the seeded rows, masked, in its strict schema', async () => {
    // The audit tab lists this member's rows; one exists once the member has been opened.
    expect((await get(auditor, `/members/${nigerian.id}`)).status).toBe(200);
    for (const tab of MEMBER_360_TABS_03A) {
      const res = await get(auditor, `/members/${nigerian.id}/${tab}`);
      expect({ tab, status: res.status }).toEqual({ tab, status: 200 });
      const text = await res.text();
      const parsed = MEMBER_360_TAB_SCHEMAS[tab].safeParse(JSON.parse(text));
      expect({ tab, issues: parsed.success ? [] : parsed.error.issues }).toEqual({
        tab,
        issues: [],
      });
      const body = JSON.parse(text) as TabBody;
      expect(body.tab).toBe(tab);
      expect(Object.keys(body.sections).sort()).toEqual([...MEMBER_360_SECTIONS[tab]].sort());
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

  test('the masked and rule 5 fields read as the tab declares them', async () => {
    const tab = async (name: Member360Tab) =>
      ((await (await get(auditor, `/members/${nigerian.id}/${name}`)).json()) as TabBody).sections;
    const profile = await tab('profile');
    expect(profile.profile!.items[0]).toMatchObject({
      age: ageOn(nigerian.birthDate, new Date()),
      location_source: 'gps',
    });
    expect(profile.profile!.items[0]).not.toHaveProperty('location');
    const faith = profile.answers!.items.find((item) => item.set_key === 'faith');
    expect(faith).toMatchObject({
      sensitive: true,
      answered: true,
      needs_consent: 'faith',
      options: null,
    });
    const drink = profile.answers!.items.find((item) => item.set_key === 'drink');
    expect(drink).toMatchObject({ sensitive: false, options: [{ key: 'social_weekends' }] });
    expect(
      profile.preference_options!.items.find((item) => item.set_key === 'faith'),
    ).toMatchObject({
      sensitive: true,
      count: 1,
      options: null,
    });
    const devices = await tab('devices');
    expect(devices.devices!.items[0]).toMatchObject({ id: seeded.deviceId, last_ip: '102.89.*.*' });
    expect(devices.push_tokens!.items[0]).toMatchObject({
      token_last4: seeded.pushToken.slice(-4),
    });
    expect(devices.oauth_identities!.items[0]).toMatchObject({ provider_email: 'o***@e***.test' });
    expect(Object.keys(devices.password!.items[0]!).sort()).toEqual([
      'breach_checked_at',
      'must_change',
      'set_at',
    ]);
    expect(devices.login_attempts!.items[0]).toMatchObject({ ip: '198.51.*.*' });
    const consents = await tab('consents');
    const terms = consents.history!.items.find((item) => item.id === seeded.consentId);
    expect(terms).toMatchObject({ ip: '198.51.*.*', user_agent: 'Chrome on Android' });
    expect(consents.current!.items.map((item) => item.kind).sort()).toEqual(['faith', 'terms']);
    const verification = await tab('verification');
    // MOD-05-API-03b: the dial code from `countries` (a reference catalogue).
    expect(verification.phones!.items[0]!.phone).toBe(`+234 *** *** ${nigerian.phone.slice(-4)}`);
    expect(verification.face_template!.items[0]).toMatchObject({
      vendor: 'aws_rekognition',
      retained_for_ban: false,
    });
    const media = await tab('media');
    expect(media.slots!.items[0]).toMatchObject({
      position: 1,
      is_main: true,
      face_match_score: 0.9876,
    });
    expect(media.history!.items).toHaveLength(1);
    const prompts = await tab('prompts');
    expect(prompts.answers!.items.map((item) => item.position)).toEqual([1, 2]);
    expect(prompts.answers!.items[1]).toMatchObject({
      transcript: 'I love long walks',
      voice: { duration_ms: 5000 },
    });
    expect(prompts.removed!.items[0]).toMatchObject({ removed_reason_code: 'contact_details' });
  });

  test('a section pages on its own: ?section=&cursor= gives the next page of that section only', async () => {
    const first = (await (
      await get(reader, `/members/${nigerian.id}/devices?section=sessions`)
    ).json()) as TabBody;
    expect(Object.keys(first.sections)).toEqual(['sessions']);
    const page1 = first.sections.sessions!;
    expect(page1.items).toHaveLength(25);
    expect(page1.next_cursor).toBeString();
    const res = await get(
      reader,
      `/members/${nigerian.id}/devices?section=sessions&cursor=${encodeURIComponent(page1.next_cursor!)}`,
    );
    expect(res.status).toBe(200);
    const second = (await res.json()) as TabBody;
    expect(MEMBER_360_TAB_SCHEMAS.devices.safeParse(second).success).toBe(true);
    expect(Object.keys(second.sections)).toEqual(['sessions']);
    const page2 = second.sections.sessions!;
    expect(page2.items).toHaveLength(2);
    expect(page2.next_cursor).toBeNull();
    // Newest first, no row twice, every seeded session once.
    const ids = [...page1.items, ...page2.items].map((item) => item.id);
    expect(new Set(ids).size).toBe(27);
    const created = [...page1.items, ...page2.items].map((item) => item.created_at as string);
    expect(created).toEqual([...created].sort().reverse());
    // The full answer shows the first page only.
    const whole = (await (await get(reader, `/members/${nigerian.id}/devices`)).json()) as TabBody;
    expect(whole.sections.sessions!.items).toHaveLength(25);
  });

  test('P-1210: each session shows its client_kind beside the device, web or app as it was started', async () => {
    const body = (await (
      await get(reader, `/members/${nigerian.id}/devices?section=sessions`)
    ).json()) as TabBody;
    expect(MEMBER_360_TAB_SCHEMAS.devices.safeParse(body).success).toBe(true);
    const items = body.sections.sessions!.items;
    // Beside the device: the next field after device_id, so the console's column sits next to it.
    const keys = Object.keys(items[0]!);
    expect(keys[keys.indexOf('device_id') + 1]).toBe('client_kind');
    const seededRows = items.filter((item) => item.device_id === seeded.deviceId);
    // The newest seeded session was started on the web, the rest in the app.
    expect(seededRows[0]!.client_kind).toBe('web');
    expect(seededRows.slice(1).every((item) => item.client_kind === 'app')).toBe(true);
    expect(items.every((item) => ['web', 'app'].includes(item.client_kind as string))).toBe(true);
  });

  test('422: a cursor without its section, a cursor of another section, a cursor on a one-page section', async () => {
    const first = (await (
      await get(reader, `/members/${nigerian.id}/devices?section=sessions`)
    ).json()) as TabBody;
    const cursor = encodeURIComponent(first.sections.sessions!.next_cursor!);
    for (const path of [
      `/members/${nigerian.id}/devices?cursor=${cursor}`,
      `/members/${nigerian.id}/devices?section=devices&cursor=${cursor}`,
      `/members/${nigerian.id}/devices?section=password&cursor=${cursor}`,
      `/members/${nigerian.id}/devices?section=billing`,
    ]) {
      const res = await get(reader, path);
      expect({ path, status: res.status }).toEqual({ path, status: 422 });
      expect(await problem(res)).toBe('validation');
    }
  });

  test('tab permissions: audit needs audit.read (403); out-of-scope tabs are 404', async () => {
    const denied = await get(reader, `/members/${nigerian.id}/audit`);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ reason: 'permission', permission: 'audit.read' });
    expect((await get(auditor, `/members/${nigerian.id}/audit`)).status).toBe(200);
    for (const tab of MEMBER_360_TABS_03A) {
      const res = await get(ghana, `/members/${nigerian.id}/${tab}`);
      expect({ tab, status: res.status }).toEqual({ tab, status: 404 });
      expect(
        (await get(reader, `/members/${erased.id}/${tab === 'audit' ? 'profile' : tab}`)).status,
      ).toBe(404);
    }
    expect((await get(ghana, `/members/${ghanaian.id}/profile`)).status).toBe(200);
  });

  // A tab is scoped by the permission that guards it: a broad users.read never widens a narrower
  // audit.read (review of #396).
  test('the audit tab is scoped by audit.read, not by users.read', async () => {
    expect((await get(mixedAuditor, `/members/${nigerian.id}/profile`)).status).toBe(200);
    const outside = await get(mixedAuditor, `/members/${nigerian.id}/audit`);
    expect(outside.status).toBe(404);
    expect(await problem(outside)).toBe('not_found');
    expect((await get(mixedAuditor, `/members/${ghanaian.id}/audit`)).status).toBe(200);
  });

  test('the devices tab writes exactly one member.tab.view; the other tabs write none', async () => {
    const count = async () =>
      (await auditRows(auditor.adminId, MEMBER_TAB_VIEW_ACTION, nigerian.id)).length;
    const before = await count();
    // The other 03a tabs that audit nothing; media writes its own row since P-1042 (below).
    for (const tab of MEMBER_360_TABS_03A.filter((name) => !AUDITED_TABS.includes(name))) {
      expect((await get(auditor, `/members/${nigerian.id}/${tab}`)).status).toBe(200);
    }
    expect(await count()).toBe(before);
    expect((await get(auditor, `/members/${nigerian.id}/devices`)).status).toBe(200);
    const rows = (await auditRows(auditor.adminId, MEMBER_TAB_VIEW_ACTION, nigerian.id)).sort(
      (x, y) => x.id - y.id,
    );
    expect(rows.length - before).toBe(1);
    expect(rows.at(-1)).toMatchObject({
      permissionKey: 'users.read',
      targetType: 'users',
      targetId: nigerian.id,
      before: null,
      after: { tab: 'devices' },
    });
    // Out of scope: no read, no row.
    expect((await get(ghana, `/members/${nigerian.id}/devices`)).status).toBe(404);
    expect(await auditRows(ghana.adminId, MEMBER_TAB_VIEW_ACTION, nigerian.id)).toHaveLength(0);
  });

  test('P-1042: the media tab writes exactly one member.tab.view (STD-11 THR-55); out of scope none', async () => {
    const count = async (who: Who) =>
      (await auditRows(who.adminId, MEMBER_TAB_VIEW_ACTION, nigerian.id)).length;
    const before = await count(reader);
    expect((await get(reader, `/members/${nigerian.id}/media`)).status).toBe(200);
    const rows = (await auditRows(reader.adminId, MEMBER_TAB_VIEW_ACTION, nigerian.id)).sort(
      (x, y) => x.id - y.id,
    );
    expect(rows.length - before).toBe(1);
    expect(rows.at(-1)).toMatchObject({
      permissionKey: 'users.read',
      targetType: 'users',
      targetId: nigerian.id,
      before: null,
      after: { tab: 'media' },
    });
    const ghanaBefore = await count(ghana);
    expect((await get(ghana, `/members/${nigerian.id}/media`)).status).toBe(404);
    expect(await count(ghana)).toBe(ghanaBefore);
  });

  test('P-1042: the audit tab and the timeline list the admin actions on the member under every kind that names it', async () => {
    const one = async (query: ReturnType<typeof sql>) =>
      ((await database.db.execute(query)) as unknown as { id: string }[])[0]!.id;
    const ids = {
      restriction: await one(
        sql`SELECT id::text AS id FROM account_restrictions WHERE user_id = ${nigerian.id}::uuid LIMIT 1`,
      ),
      report: await one(
        sql`SELECT id::text AS id FROM reports WHERE reported_user_id = ${nigerian.id}::uuid LIMIT 1`,
      ),
      case: await one(
        sql`SELECT id::text AS id FROM moderation_cases WHERE subject_user_id = ${nigerian.id}::uuid LIMIT 1`,
      ),
      badge: await one(
        sql`SELECT id::text AS id FROM badge_applications WHERE user_id = ${nigerian.id}::uuid LIMIT 1`,
      ),
      media: await one(
        sql`SELECT id::text AS id FROM media_assets WHERE user_id = ${nigerian.id}::uuid LIMIT 1`,
      ),
      otherMedia: await one(sql`
        INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, face_match,
                                  moderation_status)
        VALUES (${other.id}::uuid, 'photo', ${`p1042/${run}/other.jpg`}, 'image/jpeg', 1024,
                'active', 'match', 'approved')
        RETURNING id::text AS id`),
    };
    const stamp = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
    const action = (name: string) => `test.p${stamp}.${name}`;
    // Each kind a writer uses, by the id it writes (P-1040 finding 1); then rows that must not show.
    const named: [string, string, string][] = [
      [action('user'), 'user', nigerian.id],
      [action('profile'), 'profile', nigerian.id],
      [action('restriction'), 'account_restriction', ids.restriction],
      [action('report'), 'report', ids.report],
      [action('case'), 'moderation_case', ids.case],
      [action('badge'), 'badge_application', ids.badge],
      [action('media'), 'media_asset', ids.media],
    ];
    const unnamed: [string, string, string][] = [
      [action('other.user'), 'user', other.id],
      [action('other.media'), 'media_asset', ids.otherMedia],
      // A row id of the member's under a kind that names another table never matches.
      [action('wrong.kind'), 'group', ids.media],
    ];
    await withAuditedAdminTx(
      database,
      { actorKind: 'admin', adminId: auditor.adminId, permissionKey: 'users.read' },
      async (_tx, audit) => {
        for (const [verb, targetType, targetId] of [...named, ...unnamed]) {
          await audit({ action: verb, targetType, targetId, before: null, after: null });
        }
        // An identifier search that found the member among several (P-1042, R7).
        await audit({
          action: 'member.search.identifier',
          targetType: 'users',
          after: { kind: 'email', query: 'm***@e***.test', member_ids: [other.id, nigerian.id] },
          plain: ['kind', 'query', 'member_ids'],
        });
      },
    );
    const mine = (actions: string[]) => actions.filter((a) => a.startsWith(`test.p${stamp}.`));

    const entries = (
      (await (await get(auditor, `/members/${nigerian.id}/audit`)).json()) as TabBody
    ).sections.entries!.items;
    expect(mine(entries.map((row) => row.action as string)).sort()).toEqual(
      named.map(([verb]) => verb).sort(),
    );
    expect(entries[0]).toMatchObject({ action: 'member.search.identifier' });
    // The other member's tab lists its own rows, not this member's.
    const others = (
      (await (await get(auditor, `/members/${other.id}/audit`)).json()) as TabBody
    ).sections.entries!.items.map((row) => row.action as string);
    expect(mine(others).sort()).toEqual([action('other.media'), action('other.user')].sort());

    // The timeline's admin actions are the same rows (audit.read), looks at the member aside.
    const logged = await database.db
      .select({ id: adminAuditLog.id, action: adminAuditLog.action })
      .from(adminAuditLog)
      .where(eq(adminAuditLog.adminId, auditor.adminId));
    const idOf = new Map(logged.map((row) => [String(row.id), row.action]));
    const items = (
      (await (await get(auditor, `/members/${nigerian.id}/timeline`)).json()) as TabBody
    ).sections.items!.items;
    const actions = items
      .filter((item) => item.kind === 'admin_action')
      .map((item) => idOf.get((item.ref as { id: string }).id) ?? '');
    expect(mine(actions).sort()).toEqual(named.map(([verb]) => verb).sort());
    expect(actions).toContain('member.search.identifier');
  });

  test('rule 5: no 03a answer carries a sensitive value, the location, a face template, a liveness reference, a password hash or a whole push token', async () => {
    const answers = [await get(auditor, `/members/${nigerian.id}`)];
    for (const tab of MEMBER_360_TABS_03A)
      answers.push(await get(auditor, `/members/${nigerian.id}/${tab}`));
    for (const res of answers) {
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(leaks(text)).toEqual([]);
      assertNoUnmaskedPii(JSON.parse(text), subject(nigerian));
    }
    // The search is real: each value is in the database. Read as the owner: since 0080 (M6,
    // TRX-253) the admin API has no grant on the hash or the token at all.
    const owner = postgres(ownerUrl ?? '', { max: 1, onnotice: () => {} });
    const [stored] = await owner<Record<string, string>[]>`
      SELECT (SELECT password_hash FROM password_credentials WHERE user_id = ${nigerian.id}::uuid) AS hash,
             (SELECT token FROM push_tokens WHERE user_id = ${nigerian.id}::uuid) AS token,
             (SELECT vendor_session_id FROM liveness_sessions WHERE user_id = ${nigerian.id}::uuid) AS liveness`;
    await owner.end();
    expect({ ...stored }).toEqual({
      hash: seeded.passwordHash,
      token: seeded.pushToken,
      liveness: seeded.livenessRef,
    });
    expect(leaks(JSON.stringify(stored))).not.toEqual([]);
  });

  test('GAP-MOD05-14: the header photo, the media slots and a voice answer carry console URLs signed for at most 5 minutes; nothing unsigned, permanent or quarantined leaks', async () => {
    presigned.length = 0;
    const started = Date.now();
    const header = await get(reader, `/members/${nigerian.id}`);
    const media = await get(reader, `/members/${nigerian.id}/media`);
    const prompts = await get(reader, `/members/${nigerian.id}/prompts`);
    const bodies = [header, media, prompts];
    for (const res of bodies) expect(res.status).toBe(200);
    const [h, m, p] = (await Promise.all(bodies.map((res) => res.text()))) as [
      string,
      string,
      string,
    ];
    type Signed = { url: string | null; url_expires_at: string | null };
    const photo = (JSON.parse(h) as { header: { photo: Signed } }).header.photo;
    const tab = JSON.parse(m) as {
      sections: { slots: { items: Signed[] }; history: { items: Signed[] } };
    };
    const voice = (
      JSON.parse(p) as {
        sections: { answers: { items: { voice: (Signed & { media_id: string }) | null }[] } };
      }
    ).sections.answers.items.find((item) => item.voice)!.voice!;
    // Signed: the main photo (header and slot) and the voice note, each from the variants bucket.
    for (const signed of [photo, tab.sections.slots.items[0]!, voice]) {
      expect(signed.url).toStartWith('https://variants.test/');
      const expires = Date.parse(signed.url_expires_at!);
      expect(expires).toBeGreaterThan(started);
      expect(expires).toBeLessThanOrEqual(Date.now() + 300_000);
    }
    // The photo out of every slot names its quarantine key: never signed, so no URL.
    expect(tab.sections.history.items.map((item) => item.url)).toEqual([null]);
    expect(presigned.length).toBe(3);
    for (const ref of presigned) {
      expect(ref.bucket).toBe('variants');
      expect(ref.key).toStartWith(`u/${nigerian.id}/`);
      expect(seeded.storageKeys).not.toContain(ref.key);
      // The member-side key says an hour; the console's link lives at most 5 minutes [ADM A01].
      expect(ref.seconds).toBe(300);
    }
    // No answer carries a stored key, the variants map or an internal `_` field.
    for (const body of [h, m, p]) {
      expect(leaks(body)).toEqual([]);
      expect(body).not.toContain('"variants"');
      expect(body).not.toContain('_variants');
      expect(body).not.toContain('_main_photo');
      for (const ref of presigned) expect(body).not.toContain(ref.key);
    }
  });

  test('row-level reveal: a device last_ip and a consent ip and user_agent; the audit row holds no value', async () => {
    const device = await reveal(revealer, nigerian.id, {
      target: { device_id: seeded.deviceId },
      fields: ['last_ip'],
      reason: REASON,
    });
    expect(device.status).toBe(200);
    expect(device.headers.get('cache-control')).toBe('no-store');
    expect(await device.json()).toMatchObject({
      member_id: nigerian.id,
      target: { device_id: seeded.deviceId },
      fields: { last_ip: seeded.deviceIp },
    });
    const consent = await reveal(revealer, nigerian.id, {
      target: { consent_id: seeded.consentId },
      fields: ['ip', 'user_agent'],
      reason: REASON,
    });
    expect(consent.status).toBe(200);
    expect(((await consent.json()) as { fields: unknown }).fields).toEqual({
      ip: seeded.consentIp,
      user_agent: seeded.userAgent,
    });
    const rows = (await auditRows(revealer.adminId, 'member.pii.reveal', nigerian.id)).sort(
      (a, b) => a.id - b.id,
    );
    expect(rows.map((row) => row.after)).toEqual([
      { revealed: ['last_ip'], device_id: seeded.deviceId },
      { revealed: ['ip', 'user_agent'], consent_id: seeded.consentId },
    ]);
    for (const row of rows) {
      expect(row).toMatchObject({ permissionKey: 'users.pii.read', reason: REASON, before: null });
      assertNoUnmaskedPii(
        { ...row, ip: null },
        { ...subject(nigerian), ips: [seeded.deviceIp, seeded.consentIp] },
      );
      expect(leaks(JSON.stringify(row))).toEqual([]);
    }
  });

  test("row-level reveal: another member's row, or a field of the wrong row kind, is refused", async () => {
    const asked = (target: Json, fields: string[]) => ({ target, fields, reason: REASON });
    const foreignDevice = await reveal(
      revealer,
      nigerian.id,
      asked({ device_id: seeded.otherDeviceId }, ['last_ip']),
    );
    expect(foreignDevice.status).toBe(404);
    expect(await problem(foreignDevice)).toBe('not_found');
    expect(
      (await reveal(revealer, nigerian.id, asked({ consent_id: seeded.otherConsentId }, ['ip'])))
        .status,
    ).toBe(404);
    expect(
      (await reveal(revealer, nigerian.id, asked({ device_id: crypto.randomUUID() }, ['last_ip'])))
        .status,
    ).toBe(404);
    // Out of scope even for the member's own row.
    expect(
      (await reveal(ghana, nigerian.id, asked({ device_id: seeded.deviceId }, ['last_ip']))).status,
    ).toBe(403);
    for (const body of [
      asked({ device_id: seeded.deviceId }, ['ip']),
      asked({ consent_id: seeded.consentId }, ['last_ip']),
      asked({ device_id: seeded.deviceId }, ['email']),
      asked({ device_id: seeded.deviceId, consent_id: seeded.consentId }, ['last_ip']),
      { fields: ['last_ip'], reason: REASON },
      asked({ device_id: seeded.deviceId }, ['last_ip', 'last_ip']),
    ]) {
      const res = await reveal(revealer, nigerian.id, body);
      expect({ body, status: res.status }).toEqual({ body, status: 422 });
    }
    const targets = (await auditRows(revealer.adminId, 'member.pii.reveal'))
      .map((row) => row.after as Json)
      .filter((after) => 'device_id' in after || 'consent_id' in after)
      .map((after) => after.device_id ?? after.consent_id);
    expect(targets).not.toContain(seeded.otherDeviceId);
    expect(targets).not.toContain(seeded.otherConsentId);
  });

  // The row reveal checks scope with users.pii.read in its own transaction: a holder of the
  // permission outside the member's country gets 404 and no audit row (review of #396).
  test('row-level reveal outside the scope of users.pii.read: 404 and no audit row', async () => {
    const res = await reveal(ghanaRevealer, nigerian.id, {
      target: { device_id: seeded.deviceId },
      fields: ['last_ip'],
      reason: REASON,
    });
    expect(res.status).toBe(404);
    expect(await problem(res)).toBe('not_found');
    expect(await auditRows(ghanaRevealer.adminId, 'member.pii.reveal', nigerian.id)).toHaveLength(
      0,
    );
  });

  test('without Member 360 wired its routes answer 503 after their guard', async () => {
    const base = testAppDeps();
    const unwired = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe },
      },
    });
    for (const path of [`/members/${nigerian.id}`, `/members/${nigerian.id}/profile`]) {
      const res = await unwired.request(`/admin/v1${path}`, {
        headers: { cookie: reader.cookie, 'cf-connecting-ip': ADMIN_IP },
      });
      expect({ path, status: res.status }).toEqual({ path, status: 503 });
    }
    const row = await unwired.request(`/admin/v1/members/${nigerian.id}/pii/reveal`, {
      method: 'POST',
      headers: {
        cookie: revealer.cookie,
        'cf-connecting-ip': ADMIN_IP,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        target: { device_id: seeded.deviceId },
        fields: ['last_ip'],
        reason: REASON,
      }),
    });
    expect(row.status).toBe(503);
    expect(await problem(row)).toBe('dependency_unavailable');
  });
});
