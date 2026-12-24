import {
  readStrengthInputs,
  withMemberTx,
  writeStrength,
  type Database,
  type Tx,
} from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import type { UpgradeStepRef } from '../domain/upgrade-steps';
import type { ProfileChange } from '../domain/profile';
import type {
  MediaSlotRow,
  ProfileRow,
  ProfileStore,
  ProfileTx,
  ProfileUpdate,
} from '../application/ports';
import type { VariantSigner } from './variant-signer';

// PostgreSQL side of the member's own profile (MOD-04-API-01). Every function runs inside the
// caller's member transaction (`withMemberTx`): `profiles` is under row-level security; the media,
// prompt and preference tables have no policy, so each query names the member's id itself.

const iso = (value: unknown) =>
  value === null || value === undefined ? null : new Date(value as string).toISOString();

export const readProfile = async (tx: Tx, memberId: string): Promise<ProfileRow | null> => {
  const [row] = await tx.execute<Record<string, unknown>>(sql`
    SELECT p.nickname, p.nickname_is_default, p.nickname_changed_at::text AS nickname_changed_at,
           p.intention::text AS intention, p.bio, p.height_cm, p.relationship_history,
           p.job_title, p.employer, p.show_employer, p.industry_id, p.profile_strength,
           p.premium_sections_done, p.version,
           COALESCE((SELECT array_agg(l.language_code ORDER BY l.position, l.language_code)
                       FROM profile_languages l WHERE l.user_id = p.user_id), '{}') AS languages
      FROM profiles p WHERE p.user_id = ${memberId}::uuid`);
  if (!row) return null;
  return {
    ...(row as unknown as ProfileRow),
    nickname_changed_at: iso(row.nickname_changed_at),
    height_cm: row.height_cm === null ? null : Number(row.height_cm),
    industry_id: row.industry_id === null ? null : Number(row.industry_id),
    profile_strength: Number(row.profile_strength),
    version: Number(row.version),
  };
};

/**
 * Photo and clip slots by position; a deleted asset is left out. With a signer, each slot carries
 * a short-lived GET of its processed rendition for the member's own reads (P-0407, TRX-219).
 */
export const readMediaSlots = async (
  tx: Tx,
  memberId: string,
  signer?: VariantSigner,
): Promise<MediaSlotRow[]> => {
  const rows = await tx.execute<Record<string, unknown>>(sql`
    SELECT pm.media_id::text AS media_id, pm.kind::text AS kind, pm.position, pm.is_main,
           a.status::text AS status, a.face_match::text AS face_match,
           a.moderation_status::text AS moderation_status, pm.hidden_reason, a.variants
      FROM profile_media pm JOIN media_assets a ON a.id = pm.media_id
     WHERE pm.user_id = ${memberId}::uuid AND a.user_id = ${memberId}::uuid
       AND a.deleted_at IS NULL AND a.status <> 'deleted'
     ORDER BY pm.position`);
  return Promise.all(
    rows.map(async ({ variants, ...row }) => {
      const signed = signer
        ? await signer.sign({
            variants,
            userId: memberId,
            mediaId: row.media_id as string,
            audience: 'member',
          })
        : null;
      return {
        ...(row as unknown as MediaSlotRow),
        position: Number(row.position),
        url: signed?.url ?? null,
        url_expires_at: signed?.expires_at ?? null,
      };
    }),
  );
};

export const readPromptPositions = async (tx: Tx, memberId: string): Promise<number[]> => {
  const rows = await tx.execute<{ position: number }>(sql`
    SELECT position FROM prompt_answers
     WHERE user_id = ${memberId}::uuid AND removed_at IS NULL ORDER BY position`);
  return rows.map((row) => Number(row.position));
};

/** Upgrade flow steps done (P-0877): once each; a step already done keeps its first time. */
export const recordUpgradeSteps = async (
  tx: Tx,
  memberId: string,
  steps: readonly UpgradeStepRef[],
): Promise<void> => {
  for (const { flow, step } of steps) {
    await tx.execute(sql`
      INSERT INTO upgrade_progress (user_id, flow, step)
      VALUES (${memberId}::uuid, ${flow}::plan_t, ${step})
      ON CONFLICT DO NOTHING`);
  }
};

export const readUpgradeProgress = async (
  tx: Tx,
  memberId: string,
): Promise<{ premium: string[]; gold: string[] }> => {
  const rows = await tx.execute<{ flow: string; step: string }>(sql`
    SELECT flow::text AS flow, step FROM upgrade_progress
     WHERE user_id = ${memberId}::uuid ORDER BY completed_at, step`);
  const progress = { premium: [] as string[], gold: [] as string[] };
  for (const row of rows) {
    if (row.flow === 'premium' || row.flow === 'gold') progress[row.flow].push(row.step);
  }
  return progress;
};

export const readConfigValue = async (tx: Tx, key: string): Promise<unknown> => {
  const [row] = await tx.execute<{ value: unknown }>(
    sql`SELECT value FROM remote_config WHERE key = ${key}`,
  );
  return row?.value;
};

/** The codes of `codes` that exist in `languages`. */
export const knownLanguages = async (tx: Tx, codes: readonly string[]): Promise<Set<string>> => {
  if (codes.length === 0) return new Set();
  const rows = await tx.execute<{ code: string }>(sql`
    SELECT code FROM languages WHERE code IN (${sql.join(
      codes.map((code) => sql`${code}`),
      sql`, `,
    )})`);
  return new Set(rows.map((row) => row.code));
};

export const industryExists = async (tx: Tx, id: number): Promise<boolean> => {
  const [row] = await tx.execute(sql`SELECT 1 FROM industries WHERE id = ${id}`);
  return row !== undefined;
};

const COLUMNS: Record<Exclude<keyof ProfileChange, 'languages'>, (value: unknown) => SQL> = {
  bio: (value) => sql`bio = ${value}`,
  intention: (value) => sql`intention = ${value}::intention_t`,
  height_cm: (value) => sql`height_cm = ${value}`,
  relationship_history: (value) => sql`relationship_history = ${value}`,
  job_title: (value) => sql`job_title = ${value}`,
  employer: (value) => sql`employer = ${value}`,
  show_employer: (value) => sql`show_employer = ${value}`,
  industry_id: (value) => sql`industry_id = ${value}`,
};

/**
 * Writes the changed columns and moves the version on, only while it is still `expected`
 * (rule 1); `languages` replaces the member's whole list in the given order.
 */
export const updateProfile = async (
  tx: Tx,
  memberId: string,
  expected: number,
  change: ProfileChange,
): Promise<ProfileUpdate> => {
  const sets = (Object.keys(COLUMNS) as (keyof typeof COLUMNS)[])
    .filter((field) => field in change)
    .map((field) => COLUMNS[field](change[field]));
  const [updated] = await tx.execute<{ version: number }>(sql`
    UPDATE profiles SET ${sql.join([...sets, sql`version = version + 1`], sql`, `)}
     WHERE user_id = ${memberId}::uuid AND version = ${expected}
     RETURNING version`);
  if (!updated) {
    const [exists] = await tx.execute(
      sql`SELECT 1 FROM profiles WHERE user_id = ${memberId}::uuid`,
    );
    return { outcome: exists ? 'stale' : 'missing' };
  }
  if (change.languages !== undefined) {
    await tx.execute(sql`DELETE FROM profile_languages WHERE user_id = ${memberId}::uuid`);
    for (const [position, code] of change.languages.entries()) {
      await tx.execute(sql`
        INSERT INTO profile_languages (user_id, language_code, position)
        VALUES (${memberId}::uuid, ${code}, ${position})`);
    }
  }
  return { outcome: 'updated', version: Number(updated.version) };
};

const readLocale = async (tx: Tx, memberId: string): Promise<string> => {
  const [row] = await tx.execute<{ locale: string }>(sql`
    SELECT locale::text AS locale FROM users WHERE id = ${memberId}::uuid`);
  return row?.locale ?? 'en';
};

/** The member's rows inside an open member transaction, as the application's port. */
export const profileTx = (tx: Tx, memberId: string, signer?: VariantSigner): ProfileTx => ({
  locale: () => readLocale(tx, memberId),
  profile: () => readProfile(tx, memberId),
  mediaSlots: () => readMediaSlots(tx, memberId, signer),
  promptPositions: () => readPromptPositions(tx, memberId),
  upgradeProgress: () => readUpgradeProgress(tx, memberId),
  completeUpgradeSteps: (steps) => recordUpgradeSteps(tx, memberId, steps),
  strengthInputs: (plan) => readStrengthInputs(tx, memberId, plan),
  config: (key) => readConfigValue(tx, key),
  knownLanguages: (codes) => knownLanguages(tx, codes),
  industryExists: (id) => industryExists(tx, id),
  update: (expected, change) => updateProfile(tx, memberId, expected, change),
  // Through the guarded set_profile_strength (P-0459, TRX-251).
  writeStrength: (score) => writeStrength(tx, memberId, score),
});

export const postgresProfileStore = (
  database: Database,
  deps: { signer?: VariantSigner } = {},
): ProfileStore => ({
  inTransaction: (memberId, run) =>
    withMemberTx(database, memberId, (tx) => run(profileTx(tx, memberId, deps.signer))),
});
