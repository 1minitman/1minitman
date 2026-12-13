import { describe, expect, test } from 'bun:test';
import { chooseEmailCopy, emailCopyKeys } from './email-copy';
import {
  EMAIL_COPY_FIXTURE_CODES,
  EMAIL_COPY_FIXTURE_EXPECTED,
  EMAIL_COPY_FIXTURE_FALLBACK,
  EMAIL_COPY_FIXTURE_PARAMS,
  emailCopyFixture,
} from './testing/email-copy';
import { renderCopy } from './render';

const template = { code: 'N11', titleKey: 'n11.title', bodyKey: 'n11.body' };
const having =
  (...keys: string[]) =>
  (key: string) =>
    keys.includes(key);

describe('emailCopyKeys', () => {
  test('the e-mail pair is named after the code in lower case', () => {
    expect(emailCopyKeys('N11')).toEqual({
      subject: 'n11.email.subject',
      body: 'n11.email.body',
    });
    expect(emailCopyKeys('W03')).toEqual({
      subject: 'w03.email.subject',
      body: 'w03.email.body',
    });
  });
});

describe('chooseEmailCopy', () => {
  test('both e-mail keys present: the e-mail pair', () => {
    expect(chooseEmailCopy(template, having('n11.email.subject', 'n11.email.body'))).toEqual({
      subjectKey: 'n11.email.subject',
      bodyKey: 'n11.email.body',
      source: 'email',
    });
  });

  test('either e-mail key missing: the title and body, both or neither', () => {
    const fallback = {
      subjectKey: 'n11.title',
      bodyKey: 'n11.body',
      source: 'title_body',
    } as const;
    expect(chooseEmailCopy(template, having('n11.email.subject'))).toEqual(fallback);
    expect(chooseEmailCopy(template, having('n11.email.body'))).toEqual(fallback);
    expect(chooseEmailCopy(template, having())).toEqual(fallback);
  });

  test('the shared fixture renders to its pinned answers', () => {
    for (const code of Object.values(EMAIL_COPY_FIXTURE_CODES)) {
      const fixture = emailCopyFixture(code);
      const strings = Object.values(fixture.strings);
      const render = (present: readonly { key: string; value: string }[]) => {
        const chosen = chooseEmailCopy(
          { code, titleKey: fixture.titleKey, bodyKey: fixture.bodyKey },
          (key) => present.some((s) => s.key === key),
        );
        const text = (key: string) => {
          const found = present.find((s) => s.key === key)!;
          const out = renderCopy({ value: found.value, isIcu: true }, EMAIL_COPY_FIXTURE_PARAMS);
          return out.ok ? out.text : null;
        };
        return { subject: text(chosen.subjectKey), text: text(chosen.bodyKey) };
      };
      expect(render(strings)).toEqual(EMAIL_COPY_FIXTURE_EXPECTED);
      expect(render(strings.filter((s) => s.key !== fixture.strings.emailBody.key))).toEqual(
        EMAIL_COPY_FIXTURE_FALLBACK,
      );
    }
  });
});
