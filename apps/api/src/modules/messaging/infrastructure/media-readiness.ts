import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';

// P-0862 (TRX-636, GAP-MOD08-67): an attachment still on its way is 409 `media_not_ready`, as a
// prompt's or evidence's is, so the client retries; one that will never be sendable stays 422.
// The sender's own asset (own-read policy, 0077) of one of `kinds`, not deleted and not rejected,
// is not ready while it is still in quarantine or processing, while its moderation is pending or
// flagged (coordinator, 22 Dec 2026: a flagged one is still being decided, and the sender is never
// told it is under review), or, for a voice note, while it has no transcript yet. Anything else
// (rejected, another kind, deleted, not the sender's) is left to the definer's 422.

const VOICE_KINDS = ['chat_voice', 'voice_intro'] as const;

export const mediaNotReady = async (
  tx: Tx,
  memberId: string,
  mediaIds: readonly string[],
  kinds: readonly string[],
): Promise<boolean> => {
  const ids = [...new Set(mediaIds)];
  if (ids.length === 0) return false;
  const [row] = await tx.execute<{ waiting: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM media_assets a
       WHERE a.id = ANY (${`{${ids.join(',')}}`}::uuid[])
         AND a.user_id = ${memberId}::uuid
         AND a.deleted_at IS NULL
         AND a.kind::text = ANY (${`{${kinds.join(',')}}`}::text[])
         AND a.status <> 'rejected' AND a.moderation_status <> 'rejected'
         AND (a.status IN ('quarantine', 'processing')
              OR a.moderation_status IN ('pending', 'flagged')
              OR (a.kind::text = ANY (${`{${VOICE_KINDS.join(',')}}`}::text[])
                  AND a.transcript IS NULL))) AS waiting`);
  return row?.waiting === true;
};
