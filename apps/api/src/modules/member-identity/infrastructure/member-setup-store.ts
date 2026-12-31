import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { inetOrNull } from '../../../platform/http/inet';
import type {
  City,
  LegalDocument,
  LegalDocuments,
  SetupConfig,
  SetupStore,
  SetupTx,
} from '../application/member-setup';
import {
  CITY_RADIUS_METRES,
  DOCUMENT_CONSENTS,
  LOCATION_GRID_DEGREES,
  SIGNUP_CONSENT_KINDS,
  type CurrentConsent,
} from '../domain/member-setup';

// PostgreSQL side of MOD-03-API-03c. Profiles and consents are reached under row-level security;
// `nickname_history`, `cities`, `beta_invites` and `legal_documents` have none.

type CityRow = {
  id: number;
  name: string;
  country: string;
  timezone: string;
  market_status: City['marketStatus'];
};

const toCity = (row: CityRow | undefined): City | null =>
  row
    ? {
        id: row.id,
        name: row.name,
        country: row.country,
        timezone: row.timezone,
        marketStatus: row.market_status,
      }
    : null;

const CITY_COLUMNS = sql`id, name, country::text AS country, timezone, market_status`;

/** `redeem_beta_invite()` refuses with these: unknown code, and used / revoked / expired. */
const INVITE_REFUSALS = new Set(['P0002', '23514']);

const errorCode = (error: unknown): string | undefined => {
  for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
};

/** A point snapped to the grid before it reaches a table (GAP-MOD03-55). */
const snapped = (latitude: number, longitude: number): SQL =>
  sql`ST_SnapToGrid(ST_SetSRID(ST_MakePoint(${longitude}, ${latitude}), 4326), ${LOCATION_GRID_DEGREES})::geography`;

/**
 * One member's setup reads and writes inside a transaction the caller opened. Exported for the
 * local member seed (P-0948), so a seeded member's location is saved by the same code as
 * `PUT /v1/me/location`, users.country included (P-0949).
 */
export const setupTx = (tx: Tx, memberId: string): SetupTx => ({
  async account() {
    const [row] = await tx.execute<{
      status: string;
      step: number;
      locale: string;
      has_profile: boolean;
      nickname: string | null;
      changed_at: string | null;
    }>(sql`
      SELECT u.status::text AS status, u.onboarding_step AS step, u.locale::text AS locale,
             p.user_id IS NOT NULL AS has_profile, p.nickname,
             p.nickname_changed_at::text AS changed_at
        FROM users u LEFT JOIN profiles p ON p.user_id = u.id
       WHERE u.id = ${memberId}::uuid AND u.deleted_at IS NULL
         FOR UPDATE OF u`);
    if (!row) return null;
    return {
      status: row.status,
      step: row.step,
      locale: row.locale,
      hasProfile: row.has_profile,
      nickname: row.nickname,
      nicknameChangedAt: row.changed_at ? new Date(row.changed_at) : null,
    };
  },

  async heldByOther(nickname) {
    // nickname_is_held() (migration 0077) answers for the acting member: held by anyone else.
    const [row] = await tx.execute<{ held: boolean }>(sql`
      SELECT nickname_is_held(${nickname}) AS held`);
    return row?.held === true;
  },

  async saveDraftNickname(nickname) {
    await tx.execute(sql`
      UPDATE users
         SET onboarding_draft = coalesce(onboarding_draft, '{}'::jsonb)
                                || jsonb_build_object('nickname', ${nickname}::text, 'nickname_source', 'chosen'),
             updated_at = now()
       WHERE id = ${memberId}::uuid`);
  },

  async changeNickname(nickname, holdDays) {
    await tx.execute(sql`
      INSERT INTO nickname_history (user_id, nickname, used_from, used_to, held_until)
      SELECT user_id, nickname, coalesce(nickname_changed_at, created_at), now(),
             now() + make_interval(days => ${holdDays})
        FROM profiles WHERE user_id = ${memberId}::uuid`);
    await tx.execute(sql`
      UPDATE profiles SET nickname = ${nickname}, nickname_is_default = false,
                          nickname_changed_at = now(), updated_at = now()
       WHERE user_id = ${memberId}::uuid`);
  },

  async cityById(id) {
    const [row] = await tx.execute<CityRow>(sql`
      SELECT ${CITY_COLUMNS} FROM cities WHERE id = ${id}`);
    return toCity(row);
  },

  async nearestCity(latitude, longitude) {
    const point = sql`ST_SetSRID(ST_MakePoint(${longitude}, ${latitude}), 4326)::geography`;
    const [row] = await tx.execute<CityRow>(sql`
      SELECT ${CITY_COLUMNS} FROM cities
       WHERE ST_DWithin(centroid, ${point}, ${CITY_RADIUS_METRES})
       ORDER BY centroid <-> ${point}, id
       LIMIT 1`);
    return toCity(row);
  },

  async saveLocation({ source, point, preciseOk, city }) {
    const location = point
      ? snapped(point.latitude, point.longitude)
      : sql`(SELECT ST_SnapToGrid(centroid::geometry, ${LOCATION_GRID_DEGREES})::geography
               FROM cities WHERE id = ${city!.id})`;
    await tx.execute(sql`
      UPDATE profiles
         SET location = ${location}, location_source = ${source},
             location_precise_ok = ${preciseOk}, city_id = ${city?.id ?? null},
             city_name = ${city?.name ?? null}, country = ${city?.country ?? null},
             timezone = coalesce(${city?.timezone ?? null}, timezone),
             location_updated_at = now(), updated_at = now()
       WHERE user_id = ${memberId}::uuid`);
    // P-0949 (TRX-724, GAP-MOD03-116): the member's home country is their city's, kept in step
    // with profiles.country. users.country is what GET /v1/me, discovery, GD2's home-country rules
    // and the A35 country scopes read; nothing wrote it before.
    await tx.execute(sql`
      UPDATE users SET country = ${city?.country ?? null}, updated_at = now()
       WHERE id = ${memberId}::uuid`);
  },

  async redeemInvite(codeHash) {
    try {
      // A savepoint, so a refused code does not abort the member's transaction.
      await tx.transaction((savepoint) =>
        savepoint.execute(sql`
          SELECT redeem_beta_invite(${Buffer.from(codeHash, 'hex')}, ${memberId}::uuid)`),
      );
      return true;
    } catch (error) {
      if (INVITE_REFUSALS.has(errorCode(error) ?? '')) return false;
      throw error;
    }
  },

  async insertConsent(record) {
    const [row] = await tx.execute<{ id: string }>(sql`
      INSERT INTO consent_records (user_id, kind, action, document_id, version, screen_code,
                                   text_hash, ip, user_agent)
      VALUES (${memberId}::uuid, ${record.kind}::consent_kind_t,
              ${record.action}::consent_action_t, ${record.documentId}::uuid, ${record.version},
              ${record.screenCode},
              ${record.textHash ? Buffer.from(record.textHash, 'hex') : null},
              ${inetOrNull(record.ip)}::inet, ${record.userAgent})
      RETURNING id::text AS id`);
    return row!.id;
  },

  async signupConsentsGranted() {
    const kinds = sql.join(
      SIGNUP_CONSENT_KINDS.map((kind) => sql`${kind}`),
      sql`, `,
    );
    const [row] = await tx.execute<{ granted: number }>(sql`
      SELECT count(*)::int AS granted FROM (
        SELECT DISTINCT ON (kind) kind, action FROM consent_records
         WHERE user_id = ${memberId}::uuid AND kind::text IN (${kinds})
         ORDER BY kind, created_at DESC, id DESC) latest
       WHERE action = 'granted'`);
    return row?.granted === SIGNUP_CONSENT_KINDS.length;
  },

  async setStep(step) {
    await tx.execute(sql`
      UPDATE users SET onboarding_step = ${step}, updated_at = now() WHERE id = ${memberId}::uuid`);
  },

  // MOD-16-API-01b: a plain read (no lock); `consent_records` under row-level security, the
  // newest row per kind as `v_current_consents` has it.
  async legalConsents() {
    const [account] = await tx.execute<{ locale: string }>(sql`
      SELECT locale::text AS locale FROM users
       WHERE id = ${memberId}::uuid AND deleted_at IS NULL`);
    if (!account) return null;
    const kinds = sql.join(
      Object.keys(DOCUMENT_CONSENTS).map((kind) => sql`${kind}`),
      sql`, `,
    );
    const consents = await tx.execute<{
      kind: string;
      action: CurrentConsent['action'];
      version: string;
    }>(sql`
      SELECT DISTINCT ON (kind) kind::text AS kind, action::text AS action, version
        FROM consent_records
       WHERE user_id = ${memberId}::uuid AND kind::text IN (${kinds})
       ORDER BY kind, created_at DESC, id DESC`);
    return { locale: account.locale, consents: consents.map((c): CurrentConsent => ({ ...c })) };
  },
});

export const postgresSetupStore = (database: Database): SetupStore => ({
  inTransaction: (memberId, run) =>
    withMemberTx(database, memberId, (tx) => run(setupTx(tx, memberId))),
});

type DocumentRow = {
  id: string;
  kind: string;
  locale: string;
  version: string;
  title: string;
  short_version_md: string;
  body_md: string;
  status: 'published' | 'draft';
  published_at: string | null;
  effective_at: string | null;
  is_material_change: boolean;
  reaccept_from: string | null;
  change_summary: string | null;
};

const DOCUMENT_COLUMNS = sql`
  id::text AS id, kind::text AS kind, locale::text AS locale, version, title, short_version_md,
  body_md, status::text AS status, published_at::text AS published_at,
  effective_at::text AS effective_at, is_material_change, reaccept_from::text AS reaccept_from,
  change_summary`;

const toDocument = (row: DocumentRow | undefined): LegalDocument | null =>
  row
    ? {
        id: row.id,
        kind: row.kind,
        locale: row.locale,
        version: row.version,
        title: row.title,
        shortVersionMd: row.short_version_md,
        bodyMd: row.body_md,
        status: row.status,
        publishedAt: row.published_at ? new Date(row.published_at) : null,
        effectiveAt: row.effective_at ? new Date(row.effective_at) : null,
        isMaterialChange: row.is_material_change,
        reacceptFrom: row.reaccept_from ? new Date(row.reaccept_from) : null,
        changeSummary: row.change_summary,
      }
    : null;

/** Production serves published documents only; elsewhere the latest draft stands in (TRX-140). */
export const postgresLegalDocuments = (database: Database, appEnv: string): LegalDocuments => ({
  async current(kind, locale) {
    const [published] = await database.db.execute<DocumentRow>(sql`
      SELECT ${DOCUMENT_COLUMNS} FROM legal_documents
       WHERE kind::text = ${kind} AND locale::text = ${locale} AND status = 'published'
         AND published_at <= now() AND (effective_at IS NULL OR effective_at <= now())
       ORDER BY published_at DESC, created_at DESC LIMIT 1`);
    if (published || appEnv === 'production') return toDocument(published);
    const [draft] = await database.db.execute<DocumentRow>(sql`
      SELECT ${DOCUMENT_COLUMNS} FROM legal_documents
       WHERE kind::text = ${kind} AND locale::text = ${locale} AND status = 'draft'
       ORDER BY created_at DESC, id DESC LIMIT 1`);
    return toDocument(draft);
  },
  async byId(id) {
    const [row] = await database.db.execute<DocumentRow>(sql`
      SELECT ${DOCUMENT_COLUMNS} FROM legal_documents WHERE id = ${id}::uuid`);
    return toDocument(row);
  },
  // GAP-MOD16-03 (TRX-021; MOD-16-API-01): published rows only, in effect or not; never a draft,
  // in any environment. Reads `legal_documents` alone (no `content_revisions` snapshot).
  async version(kind, locale, version) {
    const [row] = await database.db.execute<DocumentRow>(sql`
      SELECT ${DOCUMENT_COLUMNS} FROM legal_documents
       WHERE kind::text = ${kind} AND locale::text = ${locale} AND version = ${version}
         AND status = 'published' AND published_at <= now()`);
    return toDocument(row);
  },
  // MOD-16-API-01b (rule 8): never a draft, in any environment.
  async asking(kind, locale) {
    const [row] = await database.db.execute<DocumentRow>(sql`
      SELECT ${DOCUMENT_COLUMNS} FROM legal_documents
       WHERE kind::text = ${kind} AND locale::text = ${locale}
         AND status = 'published' AND published_at <= now()
         AND reaccept_from IS NOT NULL AND reaccept_from <= now()
       ORDER BY published_at DESC, created_at DESC LIMIT 1`);
    return toDocument(row);
  },
  async published(kind, locale) {
    const rows = await database.db.execute<DocumentRow>(sql`
      SELECT ${DOCUMENT_COLUMNS} FROM legal_documents
       WHERE kind::text = ${kind} AND locale::text = ${locale}
         AND status = 'published' AND published_at <= now()
       ORDER BY published_at DESC, created_at DESC`);
    return rows.map((row) => toDocument(row)!);
  },
});

/** The module's remote-config values; a missing or impossible value is 503, never a default. */
export const postgresSetupConfig = (database: Database): SetupConfig => {
  const read = async (key: string) => {
    const [row] = await database.db.execute<{ value: unknown }>(sql`
      SELECT value FROM remote_config WHERE key = ${key}`);
    return row?.value;
  };
  const days = async (key: string) => {
    const value = await read(key);
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 3650) {
      throw new ProblemError('dependency_unavailable');
    }
    return value;
  };
  return {
    nicknameCooldownDays: () => days('nickname.change_cooldown_days'),
    nicknameHoldDays: () => days('nickname.hold_days'),
    async betaRequiresInvite() {
      const value = await read('markets.beta_requires_invite');
      if (typeof value !== 'boolean') throw new ProblemError('dependency_unavailable');
      return value;
    },
  };
};
