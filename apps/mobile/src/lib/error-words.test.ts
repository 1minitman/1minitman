import { CLIENT_ERROR_CODES, PROBLEM_CODES } from '@1minitman/contracts';
import { createTranslator, type MessageKey } from '@1minitman/i18n';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { AppError, clientError } from './errors';
import { errorText } from './i18n';

// P-1335 (TRX-1109): a member never reads a bare place ("{request_id}", "{seconds}"). H3 and H4
// showed `error.internal` as written, and `errorText` left `{request_id}` or `{seconds}` in the
// words whenever an answer carried no reference or no wait (an error made on the device, a proxy's
// own 500 or 429).

const en = createTranslator('en');
const t = (key: MessageKey) => en(key);
const CODES = [...Object.keys(PROBLEM_CODES), ...CLIENT_ERROR_CODES];

const failure = (reason: string, extra: { requestId?: string; seconds?: number } = {}) =>
  new AppError({
    reason,
    status: null,
    requestId: extra.requestId ?? null,
    retry: 'never',
    fields: [],
    upsell: null,
    until: null,
    retryAfterSeconds: extra.seconds ?? null,
  });

describe('errorText with the real catalogue', () => {
  test('every code, with no reference and no wait: no place left as written', () => {
    const bare = CODES.filter((code) => errorText(t, failure(code)).includes('{'));
    expect(bare).toEqual([]);
    // A code this build has no words for takes the internal wording's no-reference form.
    expect(errorText(t, failure('some_newer_code'))).toBe(en('common.problemNoRef'));
  });

  test('every code, with a reference and a wait: the values filled, none left as written', () => {
    for (const code of CODES) {
      const words = errorText(t, failure(code, { requestId: 'req_12345678', seconds: 42 }));
      expect(words).not.toContain('{');
      // A code with no words of its own takes the internal wording.
      const own = en(`error.${code}` as MessageKey) as string | undefined;
      if ((own ?? en('error.internal')).includes('{request_id}')) {
        expect(words).toContain('req_12345678');
      }
    }
  });

  test('the three no-reference and no-wait forms, and the full forms when the values are there', () => {
    expect(errorText(t, failure('internal'))).toBe(
      'We hit a problem on our side. Try again, or contact support.',
    );
    expect(errorText(t, failure('device_unavailable'))).toBe(
      'We hit a problem on our side. Try again, or contact support.',
    );
    expect(errorText(t, clientError('bad_response', { status: 502 }))).toBe(
      "We got an answer we didn't expect. Try again, or contact support.",
    );
    expect(errorText(t, failure('rate_limited'))).toBe(
      "That's a lot of tries. Wait a moment and try again.",
    );
    expect(errorText(t, failure('internal', { requestId: 'req_1' }))).toBe(
      'We hit a problem on our side. Try again, or contact support and quote reference req_1.',
    );
    expect(errorText(t, clientError('bad_response', { requestId: 'req_2' }))).toContain(
      'quote reference req_2.',
    );
    expect(errorText(t, failure('rate_limited', { seconds: 1 }))).toBe(
      "That's a lot of tries. Wait 1 second and try again.",
    );
  });
});

// The source half: a key whose words name a value is never shown by `t()` alone.
const SRC = join(__dirname, '..');
const sources = (dir: string, wanted = /^(?!.*\.test\.tsx?$).*\.tsx?$/): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path, wanted);
    return wanted.test(name) ? [path] : [];
  });
const PLACED = /\{\s*[A-Za-z_]\w*\s*[,}]/;
// A call whose words are filled or split on their places by the call around it.
const HANDLED = /(?:fillMessage|splitPlaces)\(\s*$/;
// Template keys whose `${…}` runs over a closed set: the keys that set makes are checked instead
// of every key the pattern could match (a matching key outside the set, like `deck.empty.filters`
// or `pm1.upload.uploading`, is never what the call shows).
const CLOSED_SETS: Record<string, readonly string[]> = {
  // The deck's empty reasons (`DECK_EMPTY_REASONS`).
  "deck.empty.${empty?.reason ?? 'no_candidates'}": [
    'deck.empty.no_candidates',
    'deck.empty.seen_all_today',
  ],
  // SlotGrid's two moves.
  'pm1.${name}': ['pm1.moveEarlier', 'pm1.moveLater'],
  // A media slot's kind.
  'pm1.${kind}': ['pm1.photo', 'pm1.clip'],
  'pm1.${slot.kind}': ['pm1.photo', 'pm1.clip'],
};

// Every English key, read from the catalogue's files (the package exports no list of them).
const LOCALE_EN = join(__dirname, '../../../../packages/i18n/src/locales/en');
const KEYS = sources(LOCALE_EN, /\.json$/).flatMap((path) =>
  Object.keys(JSON.parse(readFileSync(path, 'utf8')) as Record<string, string>),
) as MessageKey[];

test('no `t()` of a key whose words name a value shows them unfilled', () => {
  expect(KEYS.length).toBeGreaterThan(1000);
  const bare: string[] = [];
  for (const path of sources(SRC)) {
    const text = readFileSync(path, 'utf8');
    for (const call of text.matchAll(/\bt\(\s*(?:'([\w.]+)'|`([^`]+)`)/g)) {
      const at = call.index ?? 0;
      if (HANDLED.test(text.slice(Math.max(0, at - 40), at))) continue;
      // `.split(` straight after: the words are drawn in parts around their places.
      if (/^\s*\)\s*\.split\(/.test(text.slice(at + call[0].length, at + call[0].length + 40))) {
        continue;
      }
      const where = `${relative(SRC, path)}:${text.slice(0, at).split('\n').length}`;
      if (call[1]) {
        if (PLACED.test(en(call[1] as MessageKey) ?? '')) bare.push(`${where} ${call[1]}`);
        continue;
      }
      const template = call[2] as string;
      const closed = CLOSED_SETS[template];
      if (closed) {
        for (const key of closed) {
          if (!KEYS.includes(key as MessageKey) || PLACED.test(en(key as MessageKey))) {
            bare.push(`${where} ${template} (${key})`);
          }
        }
        continue;
      }
      const pattern = new RegExp(
        `^${template
          .split(/\$\{[^}]*\}/)
          .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
          .join('.+')}$`,
      );
      const hits = KEYS.filter((key) => pattern.test(key) && PLACED.test(en(key)));
      if (hits.length > 0) bare.push(`${where} ${template} (${hits.join(', ')})`);
    }
  }
  expect(bare).toEqual([]);
});
