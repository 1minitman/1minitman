import { describe, expect, test } from 'bun:test';
import {
  copyKeysOf,
  pickCopy,
  previewItems,
  TEST_PREFIX,
  testEmail,
  type CopyRow,
  type IcuCheck,
} from './preview';

// The pure side of MOD-11-API-04b: the copy fallback, the parts and the test e-mail.

const template = {
  code: 'N90',
  channels: ['email', 'sms'],
  title_key: 't',
  body_key: 'b',
  deep_link: '/x/:id',
};
const row = (key: string, locale: string, value: string, isIcu = true): CopyRow => ({
  key,
  locale,
  value,
  isIcu,
});
const strings = [
  row('t', 'en', 'Hi {name}'),
  row('b', 'en', 'Open {link}'),
  row('t', 'fr', 'Salut'),
];
const syntax = { message: 'bad', line: 1, column: 4 };
const noCheck: IcuCheck = () => null;

describe('pickCopy', () => {
  test('the asked locale, else en, else nothing', () => {
    expect(pickCopy(strings, 't', 'fr')).toEqual({
      copy: { value: 'Salut', isIcu: true, locale: 'fr' },
      locale: 'fr',
    });
    expect(pickCopy(strings, 'b', 'fr')?.locale).toBe('en');
    expect(pickCopy(strings, 'z', 'en')).toBeNull();
  });
});

describe('previewItems', () => {
  test('one item per locale and channel; sms has no title and counts segments', () => {
    const items = previewItems(
      template,
      strings,
      {
        params: { name: 'Ada', id: 7 },
        locales: ['en', 'fr'],
        channels: ['email', 'sms'],
        linkBase: 'https://s.test',
      },
      noCheck,
    );
    expect(items.map((item) => `${item.locale}:${item.channel}`)).toEqual([
      'en:email',
      'en:sms',
      'fr:email',
      'fr:sms',
    ]);
    expect(items[1]).toEqual({
      locale: 'en',
      channel: 'sms',
      title: null,
      body: { text: 'Open https://s.test/x/7', copy_locale: 'en', problem: null },
      sms_segments: 1,
    });
    expect(items[2]?.title).toEqual({ text: 'Salut', copy_locale: 'fr', problem: null });
  });

  test('a copy that does not render shows icu_syntax when the check finds one, else unrenderable', () => {
    const broken = [row('t', 'en', '{n, plural, one {x}'), row('b', 'en', 'B')];
    const input = { params: {}, locales: ['en'], channels: ['email'], linkBase: undefined };
    expect(previewItems(template, broken, input, noCheck)[0]?.title?.problem).toEqual({
      code: 'unrenderable',
    });
    expect(previewItems(template, broken, input, () => syntax)[0]?.title?.problem).toEqual({
      code: 'icu_syntax',
      ...syntax,
    });
  });
});

describe('testEmail', () => {
  const input = { params: { name: 'Ada', id: 7 }, linkBase: 'https://s.test', locale: 'en' };

  test('the subject carries the test prefix; the body is the rendered body', () => {
    expect(testEmail(template, strings, input, noCheck)).toEqual({
      ok: true,
      subject: `${TEST_PREFIX}Hi Ada`,
      text: 'Open https://s.test/x/7',
    });
  });

  test('the first part that does not render, with the field it points at', () => {
    const refused = (rows: CopyRow[], extra = {}, check: IcuCheck = noCheck) =>
      testEmail(template, rows, { ...input, ...extra }, check);
    expect(refused([row('b', 'en', 'B')])).toMatchObject({
      ok: false,
      path: 'title',
      message: expect.stringContaining('No published copy'),
    });
    expect(refused(strings, { params: { id: 7 } })).toMatchObject({ path: 'params.name' });
    expect(refused(strings, { linkBase: undefined })).toMatchObject({
      path: 'body',
      message: expect.stringContaining('GAP-MOD11-20'),
    });
    // GAP-MOD11-19 (P-0337): a plural renders; its count is a value like any other.
    const plural = [row('t', 'en', '{n, plural, one {# day} other {# days}}'), row('b', 'en', 'B')];
    expect(refused(plural)).toMatchObject({ path: 'params.n' });
    expect(testEmail(template, plural, { ...input, params: { n: 2 } }, noCheck)).toEqual({
      ok: true,
      subject: `${TEST_PREFIX}2 days`,
      text: 'B',
    });
    const malformed = [row('t', 'en', '{n, plural, one {x}'), row('b', 'en', 'B')];
    expect(refused(malformed)).toMatchObject({
      path: 'title',
      message: expect.stringContaining('cannot render'),
    });
    expect(refused(malformed, {}, () => syntax)).toMatchObject({
      path: 'title',
      message: 'The copy is not valid ICU: bad',
    });
  });
});

describe("a template's own e-mail copy (P-0285)", () => {
  const withEmail = [
    ...strings,
    row('n90.email.subject', 'en', 'Mail for {name}'),
    row('n90.email.body', 'en', 'Long mail, {name}: {link}'),
  ];
  const input = {
    params: { name: 'Ada', id: 7 },
    locales: ['en'],
    channels: ['email', 'sms'],
    linkBase: 'https://s.test',
  };

  test('e-mail takes the e-mail pair when both are published; SMS keeps the body', () => {
    const [email, sms] = previewItems({ ...template }, withEmail, input, noCheck);
    expect([email!.title?.text, email!.body.text]).toEqual([
      'Mail for Ada',
      'Long mail, Ada: https://s.test/x/7',
    ]);
    expect([sms!.title, sms!.body.text]).toEqual([null, 'Open https://s.test/x/7']);
  });

  test('with only one of the pair, e-mail falls back to the title and body', () => {
    const half = withEmail.filter((s) => s.key !== 'n90.email.body');
    const [email] = previewItems({ ...template }, half, input, noCheck);
    expect([email!.title?.text, email!.body.text]).toEqual(['Hi Ada', 'Open https://s.test/x/7']);
  });

  test('the test e-mail is the chosen pair, with the [TEST] prefix', () => {
    expect(
      testEmail(
        { ...template },
        withEmail,
        { locale: 'en', params: input.params, linkBase: input.linkBase },
        noCheck,
      ),
    ).toEqual({
      ok: true,
      subject: `${TEST_PREFIX}Mail for Ada`,
      text: 'Long mail, Ada: https://s.test/x/7',
    });
  });

  test('copyKeysOf names the title, the body and the e-mail pair', () => {
    expect(copyKeysOf({ code: 'N90', title_key: 't', body_key: 'b' })).toEqual([
      't',
      'b',
      'n90.email.subject',
      'n90.email.body',
    ]);
  });
});
