import { createHash, randomInt } from 'node:crypto';

/**
 * Admin recovery codes (MOD-01 rule 15, [ADM A02], AD-02): exactly 10 per batch, shown once,
 * stored as SHA-256 of the normalised code (upper case, no spaces or dashes;
 * `admin_recovery_codes.code_hash` comment), single use through `admin_consume_recovery_code()`.
 *
 * **Recommendation** (GAP-MOD01-15): 10 characters from Crockford's base32 alphabet (no I, L, O
 * or U, so nothing reads as another character), about 50 bits each, shown as `XXXXX-XXXXX`.
 */
export const RECOVERY_CODES_PER_BATCH = 10;
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LENGTH = 10;

/** Upper case without spaces or dashes; Crockford's look-alikes read as the digits they resemble. */
export const normaliseRecoveryCode = (code: string): string =>
  code.toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');

export const recoveryCodeDigest = (code: string): Uint8Array =>
  new Uint8Array(createHash('sha256').update(normaliseRecoveryCode(code), 'utf8').digest());

export const looksLikeRecoveryCode = (code: string): boolean =>
  new RegExp(`^[${ALPHABET}]{${CODE_LENGTH}}$`).test(normaliseRecoveryCode(code));

/** A new batch: the codes to show once, and their digests to store. */
export const newRecoveryCodes = (): { codes: string[]; digests: Uint8Array[] } => {
  const codes = new Set<string>();
  while (codes.size < RECOVERY_CODES_PER_BATCH) {
    let raw = '';
    for (let i = 0; i < CODE_LENGTH; i++) raw += ALPHABET[randomInt(ALPHABET.length)];
    codes.add(`${raw.slice(0, 5)}-${raw.slice(5)}`);
  }
  const list = [...codes];
  return { codes: list, digests: list.map(recoveryCodeDigest) };
};
