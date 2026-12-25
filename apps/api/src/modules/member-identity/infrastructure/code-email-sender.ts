import { enqueueNotification, withMemberTx, type Database } from '@1minitman/db';
import { createHash } from 'node:crypto';
import type { FieldCipher } from '../../../platform/crypto';
import type { CodeEmailSender } from '../application/credential-ports';

// The one-time code e-mail (P-0977, TRX-752; GAP-MOD03-24, GAP-MOD03-31): N39 "Your code" (0023,
// e-mail only) through the notification outbox, which the worker delivers (MOD-11-WRK-01a). The
// code never rests in clear: it travels sealed in `params.code_enc`, bound to the code's challenge
// (`recipient_ref_id`), which delivery opens and then removes (GAP-MOD11-13, TRX-147); nothing here
// logs it. A member's code (password reset, new device, re-auth, linking a provider) is a member
// row in that member's transaction, so their own address is used; an e-mail sign-up's goes to an
// address with no account yet: a `signup` row with the address sealed and hashed (0023, rule 22).
// `{minutes}` is the code's life from now, rounded up. No field key: there is no sender (503).

export const N39 = 'N39';
/** The column the code is sealed for (`notifications.params.code_enc`). */
export const CODE_PARAM_COLUMN = 'notifications.params.code_enc';
/** The column a sign-up address is sealed for (`notifications.recipient_enc`). */
export const RECIPIENT_COLUMN = 'notifications.recipient_enc';

const utf8 = (text: string) => new TextEncoder().encode(text);

/** SHA-256 of the trimmed, lower-cased address (`recipient_hash`). */
const addressDigest = (email: string) =>
  new Uint8Array(createHash('sha256').update(email.trim().toLowerCase(), 'utf8').digest());

/** Whole minutes left until `expiresAt`, rounded up, at least 1. */
export const minutesLeft = (expiresAt: Date, now: Date) =>
  Math.max(1, Math.ceil((expiresAt.getTime() - now.getTime()) / 60_000));

export const outboxCodeEmailSender = (deps: {
  database: Database;
  cipher: FieldCipher;
  now?: () => Date;
}): CodeEmailSender => ({
  async send(input) {
    const now = deps.now?.() ?? new Date();
    const sealed = await deps.cipher.encrypt(
      CODE_PARAM_COLUMN,
      input.challengeId,
      utf8(input.code),
    );
    // Written inline in each call below, so the TRX-176 check (`enqueue-arguments.test.ts`)
    // reads N39's arguments: `minutes`, and `code` from the sealed `code_enc`.
    const minutes = minutesLeft(input.expiresAt, now);
    const codeEnc = Buffer.from(sealed).toString('base64');
    // One message per code: a repeat of the same challenge is dropped by the outbox.
    const dedupeKey = `code:${input.challengeId}`;
    if (input.memberId) {
      const memberId = input.memberId;
      await withMemberTx(deps.database, memberId, (tx) =>
        enqueueNotification(tx, {
          templateCode: N39,
          recipient: { kind: 'member', userId: memberId, sourceId: input.challengeId },
          locale: input.locale,
          params: { minutes, code_enc: codeEnc },
          dedupeKey,
        }),
      );
      return;
    }
    const address = input.to.trim().toLowerCase();
    const addressEncrypted = await deps.cipher.encrypt(
      RECIPIENT_COLUMN,
      input.challengeId,
      utf8(address),
    );
    await deps.database.db.transaction((tx) =>
      enqueueNotification(tx, {
        templateCode: N39,
        recipient: {
          kind: 'signup',
          channel: 'email',
          addressEncrypted,
          addressHash: addressDigest(address),
          sourceId: input.challengeId,
        },
        locale: input.locale,
        params: { minutes, code_enc: codeEnc },
        dedupeKey,
      }),
    );
  },
});
