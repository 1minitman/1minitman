import { withMemberTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { VariantSigner } from '../../member-profile/infrastructure/variant-signer';
import type {
  AnswerRow,
  PromptRow,
  PromptStore,
  RemovedRow,
  VoiceMedia,
} from '../application/prompt-ports';

export type { PromptStore } from '../application/prompt-ports';

// PM8's tables (MOD-04-API-03, TRX-203): `prompts` (the catalogue) and `prompt_answers`. At most
// 3 live answers, one per position and one per prompt (`uq_prompt_slot`, `uq_prompt_once`), text
// xor voice (CHECKs) [SQL]. Every query is scoped to the member, inside a member transaction.

type Tx = Parameters<Parameters<typeof withMemberTx>[2]>[0];

const ANSWER_COLUMNS = sql`position, prompt_id, kind::text AS kind, text_answer AS text,
  media_id::text AS media_id, voice_duration_ms, moderation_status::text AS moderation_status,
  to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at`;

/** Postgres' unique-violation code, and the constraint it names. */
const uniqueViolation = (error: unknown): string | null => {
  const e = error as {
    code?: string;
    constraint_name?: string;
    constraint?: string;
    cause?: unknown;
  };
  const inner = (e.cause ?? e) as { code?: string; constraint_name?: string; constraint?: string };
  const code = inner.code ?? e.code;
  if (code !== '23505') return null;
  return inner.constraint_name ?? inner.constraint ?? e.constraint_name ?? e.constraint ?? '';
};

type StoredAnswer = Omit<AnswerRow, 'voice_url' | 'voice_url_expires_at'>;

/**
 * The member's own recording, signed for them to play back (P-0806, GAP-MOD04-52): an active,
 * processed `voice_prompt` asset of theirs, whatever its moderation (their own answer is heard
 * while it is still being checked). Unlike the cards' signer (`variantCardPhotoSigner`, approved
 * only, for other members), this one is only ever called for `memberId`'s own answers, inside their
 * own member transaction, and checks the owner again: another member's asset signs to null.
 */
export const signOwnVoice = async (
  t: Tx,
  signer: VariantSigner | undefined,
  memberId: string,
  mediaId: string,
): Promise<{ url: string; expires_at: string } | null> => {
  if (!signer) return null;
  const [asset] = await t.execute<{ variants: unknown }>(sql`
    SELECT variants FROM media_assets
     WHERE id = ${mediaId}::uuid AND user_id = ${memberId}::uuid AND kind = 'voice_prompt'
       AND status = 'active' AND deleted_at IS NULL`);
  if (!asset) return null;
  const signed = await signer.sign({
    variants: asset.variants,
    userId: memberId,
    mediaId,
    audience: 'member',
  });
  return signed ? { url: signed.url, expires_at: signed.expires_at } : null;
};

export const createPromptStore = (
  database: Database,
  deps: { signer?: VariantSigner } = {},
): PromptStore => {
  const tx = <T>(memberId: string, run: (t: Tx) => Promise<T>) =>
    withMemberTx(database, memberId, run);
  const answerIn = async (t: Tx, memberId: string, position: number) => {
    const [row] = await t.execute<StoredAnswer>(sql`
      SELECT ${ANSWER_COLUMNS} FROM prompt_answers
       WHERE user_id = ${memberId}::uuid AND position = ${position} AND removed_at IS NULL`);
    return row ?? null;
  };
  const withVoiceUrl = async (t: Tx, memberId: string, row: StoredAnswer): Promise<AnswerRow> => {
    const signed =
      row.kind === 'voice' && row.media_id
        ? await signOwnVoice(t, deps.signer, memberId, row.media_id)
        : null;
    return {
      ...row,
      voice_url: signed?.url ?? null,
      voice_url_expires_at: signed?.expires_at ?? null,
    };
  };
  const answerOut = async (t: Tx, memberId: string, position: number) =>
    withVoiceUrl(t, memberId, (await answerIn(t, memberId, position))!);

  return {
    async catalogue() {
      const rows = await database.db.execute<PromptRow>(sql`
        SELECT id, key, text_key, allows_text, allows_voice, sort FROM prompts
         WHERE is_active ORDER BY sort, id`);
      return [...rows];
    },

    async memberLocale(memberId) {
      const [row] = await database.db.execute<{ locale: string }>(sql`
        SELECT locale::text AS locale FROM users WHERE id = ${memberId}::uuid`);
      return row?.locale ?? 'en';
    },

    async prompt(promptId) {
      const [row] = await database.db.execute<PromptRow>(sql`
        SELECT id, key, text_key, allows_text, allows_voice, sort FROM prompts
         WHERE id = ${promptId} AND is_active`);
      return row ?? null;
    },

    voiceMedia: (memberId, mediaId) =>
      tx(memberId, async (t) => {
        const [row] = await t.execute<VoiceMedia>(sql`
          SELECT kind::text AS kind, status::text AS status, duration_ms FROM media_assets
           WHERE id = ${mediaId}::uuid AND user_id = ${memberId}::uuid AND deleted_at IS NULL`);
        return row ?? null;
      }),

    answers: (memberId) =>
      tx(memberId, async (t) => {
        const rows = await t.execute<StoredAnswer>(sql`
          SELECT ${ANSWER_COLUMNS} FROM prompt_answers
           WHERE user_id = ${memberId}::uuid AND removed_at IS NULL ORDER BY position`);
        const out: AnswerRow[] = [];
        for (const row of rows) out.push(await withVoiceUrl(t, memberId, row));
        return out;
      }),

    async put(memberId, position, write) {
      const text = write.kind === 'text' ? write.text : null;
      const mediaId = write.kind === 'voice' ? write.mediaId : null;
      const duration = write.kind === 'voice' ? write.durationMs : null;
      const attempt = () =>
        tx(memberId, async (t) => {
          // A replaced answer is written over in place: a new prompt or kind starts `pending` again.
          const [updated] = await t.execute<{ position: number }>(sql`
            UPDATE prompt_answers
               SET prompt_id = ${write.promptId}, kind = ${write.kind}::prompt_answer_kind_t,
                   text_answer = ${text}, media_id = ${mediaId}::uuid,
                   voice_duration_ms = ${duration}, transcript = NULL,
                   moderation_status = 'pending', moderation_labels = '{}'::jsonb
             WHERE user_id = ${memberId}::uuid AND position = ${position} AND removed_at IS NULL
             RETURNING position`);
          if (!updated) {
            await t.execute(sql`
              INSERT INTO prompt_answers
                (user_id, prompt_id, position, kind, text_answer, media_id, voice_duration_ms)
              VALUES (${memberId}::uuid, ${write.promptId}, ${position},
                      ${write.kind}::prompt_answer_kind_t, ${text}, ${mediaId}::uuid, ${duration})`);
          }
          return answerOut(t, memberId, position);
        });
      for (let tries = 1; ; tries += 1) {
        try {
          return await attempt();
        } catch (error) {
          const clash = uniqueViolation(error);
          if (clash === 'uq_prompt_once') return 'prompt_in_use';
          // Two first answers into one empty slot at once: the other was written first, so this
          // one is written over it, as a replacement would be.
          if (clash === 'uq_prompt_slot' && tries < 2) continue;
          throw error;
        }
      }
    },

    remove: (memberId, position, undoSeconds) =>
      tx(memberId, async (t) => {
        const [row] = await t.execute<{ undo_until: string }>(sql`
          UPDATE prompt_answers
             SET removed_at = now(), removed_by_kind = 'member',
                 undo_until = now() + make_interval(secs => ${undoSeconds})
           WHERE user_id = ${memberId}::uuid AND position = ${position} AND removed_at IS NULL
           RETURNING to_char(undo_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                     AS undo_until`);
        return row?.undo_until ?? null;
      }),

    async restore(memberId, position) {
      try {
        return await tx(memberId, async (t) => {
          // Only what the member removed comes back; an admin's removal (A13) never does.
          const [removed] = await t.execute<RemovedRow>(sql`
            SELECT id::text AS id, prompt_id, removed_by_kind::text AS removed_by_kind,
                   (undo_until IS NOT NULL AND undo_until > now()) AS open
              FROM prompt_answers
             WHERE user_id = ${memberId}::uuid AND position = ${position}
               AND removed_at IS NOT NULL AND removed_by_kind = 'member'
             ORDER BY removed_at DESC LIMIT 1
             FOR UPDATE`);
          if (!removed) return 'none' as const;
          if (!removed.open) return 'window_closed' as const;
          if (await answerIn(t, memberId, position)) return 'slot_taken' as const;
          await t.execute(sql`
            UPDATE prompt_answers SET removed_at = NULL, undo_until = NULL, removed_by_kind = NULL
             WHERE id = ${removed.id}::uuid`);
          return answerOut(t, memberId, position);
        });
      } catch (error) {
        // Meanwhile the answer's prompt went live in another slot, or the slot itself was answered.
        const clash = uniqueViolation(error);
        if (clash === 'uq_prompt_once') return 'prompt_in_use';
        if (clash === 'uq_prompt_slot') return 'slot_taken';
        throw error;
      }
    },
  };
};
