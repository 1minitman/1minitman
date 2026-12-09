import { describe, expect, test } from 'bun:test';
import { isReportSensitiveKey as isSensitiveKey, REDACTED, scrubDeep, scrubText } from './index';

const R = REDACTED;

describe('scrubText', () => {
  const cases: ReadonlyArray<readonly [name: string, input: string, expected: string]> = [
    ['plain text is untouched', 'Could not load the plan list', 'Could not load the plan list'],
    ['a short number is untouched', 'Minified React error #31', 'Minified React error #31'],
    [
      'query string',
      'GET https://api.example/v1/plans?cursor=abc failed',
      'GET https://api.example/v1/plans failed',
    ],
    ['fragment', 'at https://app.example/return#token=abc', 'at https://app.example/return'],
    ['root path with a query', 'to /billing/return?tx_ref=abc', 'to /billing/return'],
    ['relative address with a query', 'to return?tx_ref=abc-1&status=ok done', 'to return done'],
    ['sign-in part of an address', 'https://user:pass@host.example/x', 'https://host.example/x'],
    [
      'identifier in a path',
      'https://app.example/billing/return/tx-ref-PATH777',
      'https://app.example/billing/return/[id]',
    ],
    [
      'identifier in a root path',
      '/billing/return/tx-ref-PATH777/done',
      '/billing/return/[id]/done',
    ],
    [
      'a script file keeps its name',
      'https://app.example/assets/index-CnK0tlFc8.js',
      'https://app.example/assets/index-CnK0tlFc8.js',
    ],
    [
      'a host with digits is kept',
      'https://pr-46123456.pages.dev/x',
      'https://pr-46123456.pages.dev/x',
    ],
    ['bearer credential', 'sent Bearer abc.def-123', `sent Bearer ${R}`],
    ['JSON Web Token', 'got eyJhbGciOiJIUzI1NiJ9.e30.c2lnbmF0dXJl back', `got ${R} back`],
    ['e-mail address', 'for member@example.com today', `for ${R} today`],
    ['percent-encoded e-mail address', 'for member%40example.com today', `for ${R} today`],
    ['phone number, E.164', 'call +2348031234567 now', `call ${R} now`],
    ['phone number, local form', 'call 0803 123 4567 now', `call ${R} now`],
    ['phone number, punctuated', 'call (080) 3123-4567 now', `call (${R} now`],
    ['card number', 'card 4242 4242 4242 4242 declined', `card ${R} declined`],
    [
      'a date and a time of day are kept',
      'Failed at 2026-12-07 03:59:13',
      'Failed at 2026-12-07 03:59:13',
    ],
    [
      'a date and a time with dots are kept',
      'at 2026-12-07 03.59.13 UTC',
      'at 2026-12-07 03.59.13 UTC',
    ],
    ['an ISO date and time are kept', 'at 2026-12-07T03:59:13Z', 'at 2026-12-07T03:59:13Z'],
    ['a date before a phone number does not save it', 'on 2026-12-07 08031234567', `on ${R}`],
    ['a number that only starts like a date', 'ref 2026-12-07 4242 4242', `ref ${R}`],
    ['an impossible date is a number', 'no 2026-13-07 03:59', `no ${R}:59`],
    // A number is read wherever it starts and to its end (MOD-00-API-11).
    ['a number after a dot', 'id user.08031234567 failed', `id user.${R} failed`],
    ['a number after a date and a time with dots', 'at 2026-12-07 03.59.13.08031234567', `at ${R}`],
    [
      'a run longer than a card number leaves no tail',
      'n 1234567890123456789012345 end',
      `n ${R} end`,
    ],
    [
      'a long run with separators leaves no tail',
      'n 1234 5678 9012 3456 7890 1234 end',
      `n ${R} end`,
    ],
    ['a number that ends against a word gives the word back', 'no 0803 123 4567 9x', `no ${R} 9x`],
    [
      'digits that are part of a word are kept',
      'build 20261207123456abc',
      'build 20261207123456abc',
    ],
    ['a decimal fraction is still one number', 'took 0.123456789 s', `took ${R} s`],
    [
      'a version number is short and kept',
      'react 19.2.1 and vite 8.0.3',
      'react 19.2.1 and vite 8.0.3',
    ],
    // By design, as on the server [TR §14]: sign-in and one-time codes travel under the name
    // `code`, so an error code written as `code: VALUE` goes too. Losing a harmless value is the
    // right trade; this row keeps the behaviour from changing unnoticed.
    ['an error code under the name code is removed', 'error code: ERR_NETWORK', `error code: ${R}`],
    ['card number, unbroken', 'card 4242424242424242 declined', `card ${R} declined`],
    [
      'key=value with a sensitive key',
      'failed tx_ref=abc-1 status=ok',
      `failed tx_ref=${R} status=ok`,
    ],
    ['key: value with a sensitive key', 'otp: 000000 rejected', `otp: ${R} rejected`],
    [
      'a JSON body quoted in a message',
      'bad body {"phone":"0803","otp":"000000","plan":"gold"}',
      `bad body {"phone":${R},"otp":${R},"plan":"gold"}`,
    ],
    ['opaque token', 'key kq7Zp2Lm9Xv4Bn8Tc3Rw6Yd1Hs5Jf0GaQe used', `key ${R} used`],
    [
      'hex hash',
      'hash 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
      `hash ${R}`,
    ],
    [
      'a long path is not an opaque run',
      'in src/components/billing/checkout/summary/planRow2',
      'in src/components/billing/checkout/summary/planRow2',
    ],
    // The key and value rule and the query step are written to read a long token once
    // (GAP-MOD00-71). These rows pin what they gave before.
    ['a key that starts with a digit', '9token=abc ok', `9token=${R} ok`],
    ['a key inside a longer name is one name', 'x9token=abc ok', 'x9token=abc ok'],
    ['a dotted key', 'a.token: abc, b', `a.token: ${R}, b`],
    ['a key after a hyphen', '-otp=1234 x', `-otp=${R} x`],
    ['a quoted key with spaces round the colon', '"token" : "a b" x', `"token" : ${R} x`],
    ['a single-quoted key and value', "'otp'='12' x", `'otp'=${R} x`],
    ['a quoted key right after a letter', 'x"token"=abc', `x"token"=${R}`],
    ['a key after an untouched pair', 'count=3 token=abc', `count=3 token=${R}`],
    ['a path with no query string is untouched', 'see /a/b/c for it', 'see /a/b/c for it'],
    ['a query string after many slashes', 'at +/+/x?y=1 z', 'at +/+/x z'],
    ['a fragment after a closing slash', 'GET /v1/plans/#top now', 'GET /v1/plans/ now'],
  ];
  for (const [name, input, expected] of cases) {
    test(name, () => expect(scrubText(input)).toBe(expected));
  }

  test('a stack frame address keeps its path and loses its query', () => {
    expect(
      scrubText('https://app.example/assets/chunk12345678?v=1', {
        keepPaths: true,
        keepRuns: true,
      }),
    ).toBe('https://app.example/assets/chunk12345678');
  });
});

describe('isSensitiveKey', () => {
  for (const key of [
    'token',
    'accessToken',
    'phone_number',
    'otp',
    'card',
    'cardNumber',
    'email',
    'Set-Cookie',
    'payload',
    'body',
    'tx_ref',
    'apiKey',
    'api_key',
    'password',
  ]) {
    test(`${key} is dropped`, () => expect(isSensitiveKey(key)).toBe(true));
  }
  for (const key of [
    'plan',
    'status',
    'url',
    'message',
    'phone_number_id',
    'token_count',
    'event_id',
    'type',
    'level',
  ]) {
    test(`${key} is kept`, () => expect(isSensitiveKey(key)).toBe(false));
  }
});

describe('scrubDeep', () => {
  test('drops a field by its name and scrubs the rest by shape, at any depth', () => {
    expect(
      scrubDeep({
        plan: 'gold',
        phone: '+2348031234567',
        nested: [{ token: 'abc', note: 'mail member@example.com' }],
        status_code: 402,
      }),
    ).toEqual({
      plan: 'gold',
      phone: R,
      nested: [{ token: R, note: `mail ${R}` }],
      status_code: 402,
    });
  });

  test('keeps what places the fault: ids, the release, script addresses', () => {
    const event = {
      event_id: '9f86d081884c7d659a2feaa0c55ad015',
      release: 'e2e0000000000000000000000000000000000000',
      environment: 'staging',
      contexts: {
        trace: { trace_id: '9f86d081884c7d659a2feaa0c55ad015', span_id: 'a3bf4f1b2b0b822c' },
      },
      frames: [
        { filename: 'https://app.example/assets/index-CnK0tlFc8.js', lineno: 63, colno: 28271 },
      ],
    };
    expect(scrubDeep(event)).toEqual(event);
  });

  test('stops at a depth limit', () => {
    let deep: unknown = 'leaf';
    for (let i = 0; i < 20; i += 1) deep = { next: deep };
    expect(JSON.stringify(scrubDeep(deep))).toContain('[truncated]');
  });
});
