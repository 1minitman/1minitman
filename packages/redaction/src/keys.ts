/**
 * The name rule: which field names must never be logged or reported. One rule for every runtime
 * (GAP-MOD00-57).
 *
 * A field is dropped when one word of its name is sensitive: the name is split on anything that
 * is not a letter or digit and on camelCase, so `access_token`, `refreshToken`, `Set-Cookie` and
 * `recovery_code` all match, unless the name ends in `id`, `ids` or `count` (`phone_number_id`,
 * `otp_challenge_id`: ids, not values). The words come from [TR §14] (message bodies, passwords,
 * codes, tokens, face data, card data) and 1MM-STD-16 section 11 (e-mail addresses, phone
 * numbers, birth dates, precise location, request and response bodies, query strings, vendor
 * payloads, `Authorization` and `Cookie`). Log a registry code as `reason` and an HTTP status as
 * `status`: a field named `code` is always dropped, because sign-in and one-time codes travel
 * under that name.
 */

export const REDACTED = '[redacted]';

const SENSITIVE_WORDS = new Set([
  // [TR §14]
  'body',
  'password',
  'passwd',
  'passphrase',
  'code',
  'codes',
  'otp',
  'pin',
  'token',
  'tokens',
  'jwt',
  'secret',
  'face',
  'selfie',
  'biometric',
  'card',
  'pan',
  'cvv',
  'cvc',
  // 1MM-STD-16 section 11
  'authorization',
  'cookie',
  'cookies',
  'email',
  'phone',
  'msisdn',
  'e164',
  'birth',
  'birthdate',
  'dob',
  'latitude',
  'longitude',
  'lat',
  'lng',
  'location',
  'query',
  'payload',
]);

/** Word pairs that name a credential although neither word does alone. */
const SENSITIVE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['api', 'key'],
  ['private', 'key'],
  ['secret', 'key'],
  ['access', 'key'],
  ['session', 'key'],
];

const words = (key: string): string[] =>
  key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/** A name ending in one of these words carries a reference or a number, not the value. */
const SAFE_LAST_WORDS = new Set(['id', 'ids', 'count']);

/** True when the name ends in a word that marks a reference or a number, not the value. */
export const endsSafely = (key: string): boolean => {
  const parts = words(key);
  return parts.length > 1 && SAFE_LAST_WORDS.has(parts[parts.length - 1] ?? '');
};

const keyRule =
  (sensitive: ReadonlySet<string>) =>
  (key: string): boolean => {
    const parts = words(key);
    if (parts.length > 1 && SAFE_LAST_WORDS.has(parts[parts.length - 1] ?? '')) return false;
    if (parts.some((part) => sensitive.has(part))) return true;
    // `apikey`, `privatekey` written as one word.
    if (parts.some((part) => SENSITIVE_PAIRS.some(([a, b]) => part === `${a}${b}`))) return true;
    return parts.some((part, i) =>
      SENSITIVE_PAIRS.some(([a, b]) => part === a && parts[i + 1] === b),
    );
  };

/** True when a field of this name must never be logged. */
export const isSensitiveKey = keyRule(SENSITIVE_WORDS);

/**
 * The same rule for an error report sent from a client, with what a payment page adds: the
 * reference a payment is known by.
 */
export const isReportSensitiveKey = keyRule(new Set([...SENSITIVE_WORDS, 'ref', 'reference']));
