// MOD-06-API-03 (P-0413, TRX-223): pure rules of the Black Badge phone step (MOD-06 plan rules 5
// and 6). No clock, database or framework.

/** `phone_type_t` [SQL]. */
export const PHONE_TYPES = ['mobile', 'fixed', 'voip', 'virtual', 'unknown'] as const;
export type PhoneType = (typeof PHONE_TYPES)[number];

export type BadgePhoneChannel = 'sms' | 'whatsapp' | 'voice';

/** Rule 5: VoIP and virtual numbers are refused (the `phone_numbers` CHECK refuses them verified). */
export const refusedPhoneType = (type: PhoneType): boolean => type === 'voip' || type === 'virtual';

/**
 * The country of an E.164 number: the longest dial code it starts with ([SQL] `countries.dial_code`,
 * e.g. `+1` and `+1876`). Null when none matches.
 */
export const countryOfNumber = (
  e164: string,
  countries: readonly { iso2: string; dialCode: string }[],
): string | null =>
  [...countries]
    .filter((country) => e164.startsWith(country.dialCode))
    .sort((a, b) => b.dialCode.length - a.dialCode.length)[0]?.iso2 ?? null;
