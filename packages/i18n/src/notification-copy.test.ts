import { describe, expect, test } from 'bun:test';
import en from './locales/en';
import {
  ARGUMENT_COPY,
  ARGUMENT_LINE_COPY,
  DISCREET_COPY,
  NOTIFICATION_ARGUMENTS,
  TEMPLATE_COPY,
  sampleArguments,
  templateKeys,
  type TemplateCode,
  type TemplateCopy,
} from './notification-copy';

// MOD-11-DB-01c (TRX-176): every template's copy is in the bundle, and its arguments are exactly
// the ones the contract declares, so an enqueuer that passes them renders every key.
const catalogue = en as Record<string, string>;
const CODES = Object.keys(TEMPLATE_COPY) as TemplateCode[];
const copyOf = (code: TemplateCode) => TEMPLATE_COPY[code] as TemplateCopy;
const argumentsIn = (value: string) => [...value.matchAll(/\{([a-z_]+)\}/g)].map((m) => m[1]!);

describe('notification copy (TRX-176)', () => {
  test('48 templates: N01 to N39 and W01 to W09, in code order', () => {
    const expected = [
      ...Array.from({ length: 39 }, (_, i) => `N${String(i + 1).padStart(2, '0')}`),
      ...Array.from({ length: 9 }, (_, i) => `W${String(i + 1).padStart(2, '0')}`),
    ];
    expect(CODES).toEqual(expected as TemplateCode[]);
  });

  test('every key of every template is in the en bundle, with no other notification key', () => {
    const keys = CODES.flatMap(templateKeys);
    for (const key of keys)
      expect({ key, present: key in catalogue }).toEqual({ key, present: true });
    const bundled = Object.keys(catalogue).filter((key) => /^[nw]\d{2}\./.test(key));
    // The only others are the argument copy (P-0307) and the argument lines (P-1179), each
    // declared below.
    expect(bundled.sort()).toEqual(
      [...keys, ...Object.keys(ARGUMENT_COPY), ...Object.keys(ARGUMENT_LINE_COPY)].sort(),
    );
  });

  test('argument lines (P-1179): ICU under a template that takes the argument, with only their own arguments', () => {
    expect(Object.keys(ARGUMENT_LINE_COPY)).toEqual(['w08.photos']);
    for (const [key, line] of Object.entries(ARGUMENT_LINE_COPY)) {
      expect(key.startsWith(`${line.template.toLowerCase()}.`)).toBe(true);
      expect(copyOf(line.template).arguments as readonly string[]).toContain(line.argument);
      const value = catalogue[key] ?? '';
      // The arguments a value names, simple or plural (`{count, plural, ...}`).
      const named = [...new Set([...value.matchAll(/\{([a-z_]+)[,}]/g)].map((m) => m[1]!))];
      expect({ key, named: named.sort() }).toEqual({ key, named: [...line.arguments].sort() });
      for (const name of line.arguments) expect(name in NOTIFICATION_ARGUMENTS).toBe(true);
      expect(value.includes("'")).toBe(false);
    }
    // W08 says how many photos the partner confirms (coordinator, 28 Dec 2026; GAP-MOD15-38).
    expect(catalogue['w08.photos']).toBe(
      '{count, plural, one {It includes # photo, and confirming agrees to it being used too.} other {It includes # photos, and confirming agrees to them being used too.}}',
    );
    expect(catalogue['w08.body']).toBe(
      'Your partner shared your story with us.{photos} Confirm you’re happy for it to be used: {link}',
    );
  });

  test('argument copy: in the bundle as plain text, under a template that takes the argument', () => {
    expect(Object.keys(ARGUMENT_COPY)).toEqual([
      'n37.inviter.team',
      'n18.device.unknown.ios',
      'n18.device.unknown.android',
      'n18.device.unknown.other',
      'n18.city.unknown',
    ]);
    for (const [key, { template, argument }] of Object.entries(ARGUMENT_COPY)) {
      expect(key.startsWith(`${template.toLowerCase()}.`)).toBe(true);
      expect(copyOf(template).arguments as readonly string[]).toContain(argument);
      expect({ key, value: catalogue[key] ?? '' }).toEqual({
        key,
        value: expect.stringMatching(/^[^{}]+$/),
      });
    }
    expect(catalogue['n37.inviter.team']).toBe('The 1minitman team');
    // N18 reads "{device} in {city}. Was this you?" with either fallback in place (P-0309).
    expect(catalogue['n18.device.unknown.ios']).toBe('An iPhone');
    expect(catalogue['n18.device.unknown.android']).toBe('An Android phone');
    expect(catalogue['n18.device.unknown.other']).toBe('A new device');
    expect(catalogue['n18.city.unknown']).toBe('an unknown place');
  });

  test('NT3 e-mail copy for exactly N11 to N16, N18 and N20', () => {
    expect(CODES.filter((code) => copyOf(code).email)).toEqual([
      'N11',
      'N12',
      'N13',
      'N14',
      'N15',
      'N16',
      'N18',
      'N20',
    ]);
    expect(templateKeys('N14')).toEqual([
      'n14.title',
      'n14.body',
      'n14.email.subject',
      'n14.email.body',
    ]);
    expect(templateKeys('N01')).toEqual(['n01.title', 'n01.body']);
  });

  test('each template declares exactly the arguments its keys use, each one known', () => {
    for (const code of CODES) {
      const used = [...new Set(templateKeys(code).flatMap((key) => argumentsIn(catalogue[key]!)))];
      expect({ code, arguments: [...copyOf(code).arguments].sort() as string[] }).toEqual({
        code,
        arguments: used.sort(),
      });
      for (const name of used) expect(name in NOTIFICATION_ARGUMENTS).toBe(true);
    }
  });

  test('every argument is used by some template, and has a sample', () => {
    const used = new Set(CODES.flatMap((code) => copyOf(code).arguments));
    expect([...used].sort() as string[]).toEqual(Object.keys(NOTIFICATION_ARGUMENTS).sort());
    for (const argument of Object.values(NOTIFICATION_ARGUMENTS))
      expect(argument.sample.length).toBeGreaterThan(0);
  });

  test('samples are given for exactly a template’s arguments', () => {
    expect(sampleArguments('N18')).toEqual({ device: 'Tecno Spark 10', city: 'Abuja' });
    expect(sampleArguments('N01')).toEqual({});
  });

  test('pinned: board copy kept word for word, settings as arguments', () => {
    expect(catalogue['n03.title']).toBe('It’s a match with {name}');
    expect(catalogue['n03.body']).toBe('You have {hours} hours to start your 1-Minute Intro.');
    expect(catalogue['n10.title']).toBe('{count} new specs are ready');
    expect(catalogue['n15.body']).toBe(
      'Update your payment to keep it. Nothing changes for {days} days.',
    );
    expect(copyOf('N22').source).toBe('nt4');
    expect(copyOf('N23').source).toBe('provisional');
  });
});

describe('discreet push copy (MOD-11 rule 9; TRX-191; GAP-MOD11-73)', () => {
  test('both keys are in the en bundle as plain text, with the provisional wording', () => {
    expect(DISCREET_COPY).toEqual({ title: 'notif.discreet.title', body: 'notif.discreet.body' });
    expect(catalogue[DISCREET_COPY.title]).toBe('1minitman');
    expect(catalogue[DISCREET_COPY.body]).toBe('You have a new notification');
    for (const key of Object.values(DISCREET_COPY)) {
      expect(catalogue[key]).toMatch(/^[^{}]+$/);
    }
  });
});
