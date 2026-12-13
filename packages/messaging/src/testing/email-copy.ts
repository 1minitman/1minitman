// One template's copy and the e-mail it must render to, shared by the delivery test
// (apps/worker) and the A25 preview and test-send test (apps/api). Apps never import each other;
// both pin this one answer, so preview and delivery agree (P-0285). Synthetic strings only.
import { emailCopyKeys } from '../email-copy';

/**
 * Template codes the two tests use, outside the seeded N01–N39 and W01–W08 and unused by other
 * tests; one each, as the suites may run at once on one database.
 */
export const EMAIL_COPY_FIXTURE_CODES = { worker: 'N87', api: 'N88' } as const;

/** The `en` strings to publish for a fixture template, and the template's own title and body keys. */
export const emailCopyFixture = (code: string) => {
  const email = emailCopyKeys(code);
  const prefix = `test.ec_${code.toLowerCase()}`;
  return {
    titleKey: `${prefix}.title`,
    bodyKey: `${prefix}.body`,
    strings: {
      title: { key: `${prefix}.title`, value: 'Push title for {name}' },
      body: { key: `${prefix}.body`, value: 'Push body for {name}.' },
      emailSubject: { key: email.subject, value: 'E-mail subject for {name}' },
      emailBody: { key: email.body, value: 'Hello {name}. This is the longer e-mail body.' },
    },
  } as const;
};

/** The sample values both tests render with. */
export const EMAIL_COPY_FIXTURE_PARAMS = { name: 'Ada' } as const;

/** What the e-mail must say with all four strings published. */
export const EMAIL_COPY_FIXTURE_EXPECTED = {
  subject: 'E-mail subject for Ada',
  text: 'Hello Ada. This is the longer e-mail body.',
} as const;

/** What it must say when the e-mail pair is incomplete (the title and body instead). */
export const EMAIL_COPY_FIXTURE_FALLBACK = {
  subject: 'Push title for Ada',
  text: 'Push body for Ada.',
} as const;
