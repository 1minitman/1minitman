import { describe, expect, test } from 'bun:test';
import { validatePublish, type MediaFacts, type PublishFacts } from './domain/validator';

// MOD-15-API-03 (P-0574, TRX-359): the publish validator, one passing case and one failing fixture
// per rule (plan §8 task 4, rules 3–13 and 16). Texts that would trip the repo-wide banned-terms
// scan are built by concatenation.

const media = (id: string, values: Partial<MediaFacts> = {}): [string, MediaFacts] => [
  id,
  {
    id,
    kind: 'image',
    decorative: false,
    altTextKey: 'alt.key',
    consentRef: null,
    isRealMemberOrModel: false,
    expiresAt: null,
    archivedAt: null,
    ready: true,
    processed: true,
    ...values,
  },
];
const M1 = '0190a000-0000-7000-8000-000000000001';
const header = {
  surface: 'bg',
  kind: 'page_header',
  content: { title: 'Synthetic' },
  blockLive: null,
};

/** A page that passes every rule; each test changes one thing. */
const base = (overrides: Partial<PublishFacts> = {}): PublishFacts => ({
  table: 'site_pages',
  row: {
    locale: 'en',
    template: 'generic',
    page_type: 'standard',
    title: 'Synthetic',
    fallback_to_en: false,
  },
  sections: [header],
  media: new Map([media(M1)]),
  approver: { legal: false, safety: false },
  offersEnabled: false,
  enFallbackPublished: false,
  pricesUsdCents: [0, 100, 250, 975],
  caps: { basic: 25, verifiedFree: 50, introHours: 24 },
  now: new Date('2026-12-15T12:00:00Z'),
  ...overrides,
});
const rich = (body: string) => ({
  surface: 'bg',
  kind: 'rich_text',
  content: { body, width: 'wide' },
  blockLive: null,
});
const codes = (facts: PublishFacts) => validatePublish(facts).map((i) => `${i.rule}:${i.reason}`);

describe('the publish validator', () => {
  test('a clean page passes', () => {
    expect(codes(base())).toEqual([]);
  });

  test('rule 3: a pcm row falling back to English needs its English row published', () => {
    const facts = base({ row: { ...base().row, locale: 'pcm', fallback_to_en: true } });
    expect(codes(facts)).toEqual(['3:fallback_missing']);
    expect(codes({ ...facts, enFallbackPublished: true })).toEqual([]);
  });

  test('rule 4: inline content within its schema, and no raw HTML anywhere', () => {
    expect(codes(base({ sections: [header, rich('<script>x</script>')] }))).toEqual(['4:raw_html']);
    expect(
      codes(base({ sections: [header, { ...rich('x'), content: { body: 'x', width: 'full' } }] })),
    ).toEqual(['4:invalid']);
    expect(codes(base({ sections: [header, rich('1 < 2 and 3 > 2')] }))).toEqual([]);
  });

  test('rule 5: sections as on save, and every referenced block published', () => {
    expect(codes(base({ sections: [rich('a')] }))).toEqual(['5:h1_source']);
    expect(
      codes(
        base({
          sections: [header, { surface: 'bg', kind: 'cta_pair', content: {}, blockLive: false }],
        }),
      ),
    ).toEqual(['5:block_not_published']);
  });

  test('rule 6: media exists, is current, has alt text, and a person photo has consent', () => {
    const feature = (id: string) => ({
      surface: 'bg',
      kind: 'media_feature',
      content: { media: id, title: 'T', body: 'B', layout: 'left' },
      blockLive: null,
    });
    expect(
      codes(base({ sections: [header, feature('0190a000-0000-7000-8000-000000000009')] })),
    ).toEqual(['6:media_missing']);
    expect(
      codes(
        base({
          sections: [header, feature(M1)],
          media: new Map([media(M1, { altTextKey: null })]),
        }),
      ),
    ).toEqual(['6:media_alt']);
    expect(
      codes(
        base({
          sections: [header, feature(M1)],
          media: new Map([media(M1, { expiresAt: new Date('2026-01-01') })]),
        }),
      ),
    ).toEqual(['6:media_expired']);
    const team = {
      surface: 'bg',
      kind: 'team_grid',
      content: { people: [{ name: 'N', role: 'R', photo: M1 }] },
      blockLive: null,
    };
    expect(codes(base({ sections: [header, team] }))).toEqual(['6:media_consent']);
    expect(
      codes(base({ sections: [header, team], media: new Map([media(M1, { consentRef: 'c-1' })]) })),
    ).toEqual([]);
  });

  test('rule 7: a figure names its source and a past date', () => {
    const trio = (asOf: string) => ({
      surface: 'bg',
      kind: 'proof_trio',
      content: { proof_stats: [{ label: 'L', value: '1', source: 'S', as_of: asOf }] },
      blockLive: true,
    });
    expect(codes(base({ sections: [header, trio('2027-01-01')] }))).toEqual(['7:stat_unsourced']);
    expect(codes(base({ sections: [header, trio('2026-12-01')] }))).toEqual([]);
  });

  test('rule 8: a story needs both partners, active consent and its reference', () => {
    // P-0855: a story also has the couple's locale and their approved text (Q1, Q2).
    const story = (row: Record<string, unknown>) => ({
      ...base({
        table: 'stories',
        sections: undefined,
        row: { locale: 'en', consented_locales: ['en'], approved_text_version: 2, ...row },
      }),
      storyConsents: [1, 2].map((partnerNo) => ({
        partnerNo,
        confirmedAt: new Date(),
        textApprovedVersion: 2,
        withdrawnAt: null,
      })),
    });
    expect(
      codes(
        story({ consent_status: 'withdrawn', both_consented_at: new Date(), consent_ref: 'c' }),
      ),
    ).toEqual(['8:story_consent']);
    expect(
      codes(story({ consent_status: 'active', both_consented_at: null, consent_ref: 'c' })),
    ).toEqual(['8:story_consent']);
    expect(
      codes(story({ consent_status: 'active', both_consented_at: new Date(), consent_ref: 'c' })),
    ).toEqual([]);
  });

  test('rule 9: prices and legal pages need a legal approver; safety pages a safety approver', () => {
    const plans = base({ row: { ...base().row, template: 'plans' } });
    expect(codes(plans)).toEqual(['9:legal_review']);
    expect(codes({ ...plans, approver: { legal: true, safety: false } })).toEqual([]);
    const withPrices = base({
      sections: [header, { surface: 'bg', kind: 'plan_cards', content: {}, blockLive: true }],
    });
    expect(codes(withPrices)).toEqual(['9:legal_review']);
    const safety = base({ row: { ...base().row, template: 'safety' } });
    expect(codes(safety)).toEqual(['9:safety_review']);
    const numbers = base({
      sections: [
        header,
        { surface: 'bg', kind: 'emergency_numbers', content: {}, blockLive: true },
      ],
    });
    expect(codes({ ...numbers, approver: { legal: false, safety: true } })).toEqual([]);
  });

  test('rule 10: no offer content while offers are off; never a prize draw', () => {
    const claim = {
      surface: 'bg',
      kind: 'offer_claim',
      content: { offer_id: M1 },
      blockLive: true,
    };
    expect(codes(base({ sections: [header, claim], media: new Map() }))).toEqual([
      '10:offers_disabled',
    ]);
    expect(
      codes(base({ sections: [header, claim], media: new Map(), offersEnabled: true })),
    ).toEqual([]);
    expect(codes(base({ sections: [header, rich('Enter our ' + 'lottery')] }))).toEqual([
      '10:prize_content',
    ]);
  });

  test('rule 11: banned terms, prices, caps, the intro window and the Black Badge claims', () => {
    const one = (text: string) => codes(base({ sections: [header, rich(text)] }));
    expect(one('Try ' + ['All', 'Access'].join(' '))).toEqual(['11:banned_term']);
    expect(one('Premium is $3.00 a month')).toEqual(['11:unknown_price']);
    expect(one('Premium is $2.50 a month')).toEqual([]);
    expect(one('See 30 specs a day')).toEqual(['11:cap_mismatch']);
    expect(one('See 25 specs a day, 50 specs a day once verified')).toEqual([]);
    expect(one('You have 48 hours to start the intro')).toEqual(['11:intro_window_mismatch']);
    expect(one('Your Black Badge renews each year')).toEqual(['11:badge_renews']);
    expect(one('We run a live phone check')).toEqual(['11:live_phone_check']);
  });

  test('rule 12: a job needs its closing date', () => {
    const job = (row: Record<string, unknown>) =>
      base({ table: 'careers_jobs', sections: undefined, row });
    expect(codes(job({ closes_at: null }))).toEqual(['12:job_closes_at']);
    expect(codes(job({ closes_at: new Date('2027-01-01') }))).toEqual([]);
  });

  test('rule 16: a coverage item needs a working https link', () => {
    const press = (row: Record<string, unknown>) =>
      base({ table: 'press_items', sections: undefined, row });
    expect(
      codes(press({ kind: 'coverage', url: 'https://example.com/a', link_status: 404 })),
    ).toEqual(['16:coverage_link']);
    expect(
      codes(
        press({
          kind: 'coverage',
          url: 'https://example.com/a',
          link_status: 200,
          link_checked_at: '2026-12-15T00:00:00Z',
        }),
      ),
    ).toEqual([]);
    expect(codes(press({ kind: 'release', link_status: null }))).toEqual([]);
  });

  test('rule 16: the link check is no older than cms.press.link_check_max_age_days (P-0854)', () => {
    // `now` is 2026-12-15T12:00:00Z.
    const press = (link_checked_at: string | null, linkCheckMaxAgeDays?: number) =>
      codes(
        base({
          table: 'press_items',
          sections: undefined,
          row: {
            kind: 'coverage',
            url: 'https://example.com/a',
            link_status: 200,
            link_checked_at,
          },
          ...(linkCheckMaxAgeDays === undefined ? {} : { linkCheckMaxAgeDays }),
        }),
      );
    // 7 days by default: exactly 7 days old still publishes, a moment older does not.
    expect(press('2026-12-08T12:00:00Z')).toEqual([]);
    expect(press('2026-12-08T11:59:59Z')).toEqual(['16:coverage_link_stale']);
    expect(press(null)).toEqual(['16:coverage_link_stale']);
    // The configured age is used.
    expect(press('2026-12-13T12:00:00Z', 1)).toEqual(['16:coverage_link_stale']);
    expect(press('2026-12-14T12:00:00Z', 1)).toEqual([]);
  });

  test('a block is checked as itself', () => {
    const block = (content: unknown, kind = 'rich_text') =>
      base({ table: 'site_blocks', sections: undefined, row: { kind, content } });
    expect(codes(block({ body: 'Fine', width: 'wide' }))).toEqual([]);
    expect(codes(block({ body: '<b>no</b>', width: 'wide' }))).toEqual(['4:raw_html']);
  });
});

describe('the publish validator: each branch of each rule (reviewer mutants, P-0574)', () => {
  const one = (text: string) => codes(base({ sections: [header, rich(text)] }));
  const feature = (id: string) => ({
    surface: 'bg',
    kind: 'media_feature',
    content: { media: id, title: 'T', body: 'B', layout: 'left' },
    blockLive: null,
  });

  test('rule 4: closing tags, comments, capitals and a tag at the very end are HTML; a lone < is not', () => {
    expect(one('a </p> b')).toEqual(['4:raw_html']);
    expect(one('a <!-- x --> b')).toEqual(['4:raw_html']);
    expect(one('a <B>x')).toEqual(['4:raw_html']);
    expect(one('ends <b')).toEqual(['4:raw_html']);
    expect(one('ends <')).toEqual([]);
    expect(one('a <1 b')).toEqual([]);
    expect(
      validatePublish(base({ row: { ...base().row, seo_description: 'x <i>y</i>' } })),
    ).toEqual([expect.objectContaining({ rule: 4, path: 'seo_description', reason: 'raw_html' })]);
  });

  test('rule 6: archived, expiring now, decorative without alt text, not ready (P-0769), and the og image', () => {
    const at = (values: Partial<MediaFacts>) =>
      codes(base({ sections: [header, feature(M1)], media: new Map([media(M1, values)]) }));
    expect(at({ archivedAt: new Date('2026-12-01') })).toEqual(['6:media_expired']);
    expect(at({ expiresAt: new Date('2026-12-15T12:00:00Z') })).toEqual(['6:media_expired']);
    expect(at({ expiresAt: new Date('2026-12-15T12:00:01Z') })).toEqual([]);
    expect(at({ altTextKey: null, decorative: true })).toEqual([]);
    expect(at({ kind: 'video', altTextKey: null, sanitised: true })).toEqual([]);
    // P-0769 (Q1): an upload that has not passed its complete check never publishes.
    expect(at({ ready: false })).toEqual(['6:media_not_ready']);
    // P-0857 (TRX-631): a ready image or illustration publishes only once processed; other kinds
    // are not re-encoded, and an upload not ready is named for that alone.
    expect(at({ processed: false })).toEqual(['6:media_unprocessed']);
    expect(at({ kind: 'illustration', processed: false })).toEqual(['6:media_unprocessed']);
    expect(at({ kind: 'video', altTextKey: null, processed: false, sanitised: true })).toEqual([]);
    expect(at({ ready: false, processed: false })).toEqual(['6:media_not_ready']);
    const og = (id: string) => base({ row: { ...base().row, og_image_id: id } });
    expect(validatePublish(og('0190a000-0000-7000-8000-000000000009'))).toEqual([
      expect.objectContaining({ rule: 6, path: 'og_image_id', reason: 'media_missing' }),
    ]);
    expect(codes(og(M1))).toEqual([]);
  });

  // P-1054 (TRX-830, M9; coordinator ruling 3): the public site shows a video only once a cleaned
  // copy exists; documents, investor documents included, publish as they are.
  test('a public-site video is refused at publish until sanitised; a document is not', () => {
    const at = (values: Partial<MediaFacts>) =>
      codes(base({ sections: [header, feature(M1)], media: new Map([media(M1, values)]) }));
    expect(at({ kind: 'video', altTextKey: null })).toEqual(['6:media_unsanitised']);
    expect(at({ kind: 'video', altTextKey: null, sanitised: false })).toEqual([
      '6:media_unsanitised',
    ]);
    expect(at({ kind: 'video', altTextKey: null, sanitised: true })).toEqual([]);
    expect(at({ kind: 'document', altTextKey: null })).toEqual([]);
    // Not ready is named for that alone.
    expect(at({ kind: 'video', altTextKey: null, ready: false })).toEqual(['6:media_not_ready']);
    const doc = (kind: string) =>
      base({
        table: 'investor_documents',
        sections: undefined,
        row: { kind: 'update', visibility: 'gated', file_id: M1 },
        approver: { legal: true, safety: false },
        media: new Map([media(M1, { kind, altTextKey: null, internalOnly: true })]),
      });
    expect(codes(doc('document'))).toEqual([]);
    expect(codes(doc('video'))).toEqual([]);
  });

  test('rule 7: a figure with no source', () => {
    const stat = { surface: 'bg', kind: 'proof_trio', blockLive: true };
    const stats = (s: Record<string, string>) =>
      codes(base({ sections: [header, { ...stat, content: { proof_stats: [s] } }] }));
    expect(stats({ label: 'L', value: '1', as_of: '2026-12-01' })).toEqual(['7:stat_unsourced']);
    expect(stats({ label: 'L', value: '1', source: 'S' })).toEqual(['7:stat_unsourced']);
  });

  test('rule 9: a legal kind needs a legal approver; emergency numbers a safety approver', () => {
    const legal = base({ row: { ...base().row, legal_kind: 'privacy' } });
    expect(codes(legal)).toEqual(['9:legal_review']);
    expect(codes({ ...legal, approver: { legal: true, safety: false } })).toEqual([]);
    const numbers = base({
      sections: [
        header,
        { surface: 'bg', kind: 'emergency_numbers', content: {}, blockLive: true },
      ],
    });
    expect(codes(numbers)).toEqual(['9:safety_review']);
    expect(codes({ ...numbers, approver: { legal: true, safety: false } })).toEqual([
      '9:safety_review',
    ]);
  });

  test('rule 10: an offer reference or teaser alone is offer content', () => {
    const named = (content: Record<string, unknown>) =>
      base({ sections: [header, { surface: 'bg', kind: 'cta_pair', content, blockLive: true }] });
    expect(codes(named({ offer_ref: 'launch' }))).toEqual(['10:offers_disabled']);
    expect(codes(named({ offer_teaser: 'soon' }))).toEqual(['10:offers_disabled']);
    expect(codes({ ...named({ offer_ref: 'launch' }), offersEnabled: true })).toEqual([]);
    expect(
      codes(
        base({
          row: { ...base().row, legal_kind: 'offer_terms' },
          approver: { legal: true, safety: false },
        }),
      ),
    ).toEqual(['10:offers_disabled']);
  });

  test('rule 11: the intro window in its "-hour intro" and "hour intro" forms', () => {
    expect(one('A 48-hour intro')).toEqual(['11:intro_window_mismatch']);
    expect(one('A 48 hour intro')).toEqual(['11:intro_window_mismatch']);
    expect(one('A 24-hour intro, 24 hours to start')).toEqual([]);
  });

  test('rule 16: a coverage link over http is refused even when it answers', () => {
    const press = (row: Record<string, unknown>) =>
      codes(base({ table: 'press_items', sections: undefined, row }));
    expect(press({ kind: 'coverage', url: 'http://example.com/a', link_status: 200 })).toEqual([
      '16:coverage_link',
    ]);
    expect(
      press({
        kind: 'coverage',
        url: 'https://example.com/a',
        link_status: 399,
        link_checked_at: '2026-12-15T00:00:00Z',
      }),
    ).toEqual([]);
    expect(press({ kind: 'coverage', url: 'https://example.com/a', link_status: 400 })).toEqual([
      '16:coverage_link',
    ]);
    expect(press({ kind: 'coverage', url: 'https://example.com/a', link_status: 199 })).toEqual([
      '16:coverage_link',
    ]);
  });
});

// MOD-15-API-06a (P-0854, TRX-628): the A29 collections through the same validator.
describe('the publish validator: FAQs, press and the journal (P-0854)', () => {
  const M2 = '0190a000-0000-7000-8000-000000000002';
  const M3 = '0190a000-0000-7000-8000-000000000003';
  const article = (row: Record<string, unknown> = {}, overrides: Partial<PublishFacts> = {}) =>
    codes(
      base({
        table: 'journal_articles',
        sections: undefined,
        row: {
          locale: 'en',
          title: 'Synthetic article',
          excerpt: 'A short excerpt',
          body: [{ kind: 'rich_text', content: { body: 'Fine words', width: 'narrow' } }],
          seo: {},
          requires_ts_review: false,
          medical_or_legal_review: false,
          ...row,
        },
        ...overrides,
      }),
    );

  test('a clean article passes; its body parts are checked as blocks (rule 4)', () => {
    expect(article()).toEqual([]);
    expect(
      article({ body: [{ kind: 'rich_text', content: { body: '<i>no</i>', width: 'narrow' } }] }),
    ).toEqual(['4:raw_html']);
    expect(article({ body: [{ kind: 'rich_text', content: { body: 'x' } }] })).toEqual([
      '4:invalid',
    ]);
    expect(article({ excerpt: 'An <b>excerpt</b>' })).toEqual(['4:raw_html']);
    expect(article({ seo: { title: '<script>' } })).toEqual(['4:raw_html']);
  });

  test("rule 6: the hero image, the author's photo (a person) and the SEO image", () => {
    expect(article({ hero_image_id: M2 })).toEqual(['6:media_missing']);
    expect(article({ hero_image_id: M1 })).toEqual([]);
    expect(article({}, { authorPhotoId: M2, media: new Map([media(M2)]) })).toEqual([
      '6:media_consent',
    ]);
    expect(
      article({}, { authorPhotoId: M2, media: new Map([media(M2, { consentRef: 'C-1' })]) }),
    ).toEqual([]);
    expect(article({ seo: { og_image: M3 } })).toEqual(['6:media_missing']);
    expect(
      article({
        body: [
          {
            kind: 'media_feature',
            content: { media: M3, title: 'A photo', body: 'Words', layout: 'left' },
          },
        ],
      }),
    ).toEqual(['6:media_missing']);
  });

  test('rule 9: a medical or legal review needs a legal approver; a safety article a safety one', () => {
    expect(article({ medical_or_legal_review: true })).toEqual(['9:legal_review']);
    expect(
      article({ medical_or_legal_review: true }, { approver: { legal: true, safety: false } }),
    ).toEqual([]);
    expect(article({ requires_ts_review: true })).toEqual(['9:safety_review']);
    expect(
      article({ requires_ts_review: true }, { approver: { legal: false, safety: true } }),
    ).toEqual([]);
  });

  test("a press item's file, logo, attachments and SEO image are checked (rule 6)", () => {
    const press = (row: Record<string, unknown>) =>
      codes(base({ table: 'press_items', sections: undefined, row: { kind: 'release', ...row } }));
    expect(press({ file_id: M1, logo_id: M1, attachment_ids: [M1] })).toEqual([]);
    expect(press({ logo_id: M2 })).toEqual(['6:media_missing']);
    expect(press({ attachment_ids: [M1, M3] })).toEqual(['6:media_missing']);
    expect(press({ seo: { og_image: M2 } })).toEqual(['6:media_missing']);
  });

  test('an FAQ: rule 10 refuses one about the offer while offers are off; rule 11 reads it', () => {
    const faq = (row: Record<string, unknown>, offersEnabled = false) =>
      codes(
        base({
          table: 'faqs',
          sections: undefined,
          offersEnabled,
          row: {
            locale: 'en',
            question: 'What is it?',
            answer_md: 'An answer.',
            topics: [],
            ...row,
          },
        }),
      );
    expect(faq({})).toEqual([]);
    expect(faq({ topics: ['home', 'offer'] })).toEqual(['10:offers_disabled']);
    expect(faq({ topics: ['offer'] }, true)).toEqual([]);
    expect(faq({ answer_md: 'Try ' + ['All', 'Access'].join(' ') })).toEqual(['11:banned_term']);
    expect(faq({ question: 'Is it a ' + 'lottery?' })).toEqual(['10:prize_content']);
  });
});

describe('the publish validator: stories, careers and investors (P-0855)', () => {
  const P1 = '0190a000-0000-7000-8000-0000000000a1';
  const P2 = '0190a000-0000-7000-8000-0000000000a2';
  const own = { licence: 'owned', consentRef: 'release-1' };
  const partner = (partnerNo: number, values: Record<string, unknown> = {}) => ({
    partnerNo,
    confirmedAt: new Date('2026-12-01T00:00:00Z'),
    textApprovedVersion: 3,
    withdrawnAt: null,
    ...values,
  });
  /** A story that passes every rule; each case changes one thing. */
  const story = (row: Record<string, unknown> = {}, overrides: Partial<PublishFacts> = {}) =>
    base({
      table: 'stories',
      sections: undefined,
      row: {
        locale: 'en',
        title: 'How we met',
        body_md: 'A walk in the park.',
        consent_status: 'active',
        both_consented_at: new Date('2026-12-01T00:00:00Z'),
        consent_ref: 'release-1',
        consented_locales: ['en', 'fr'],
        approved_text_version: 3,
        image_id: P1,
        photo_ids: [P2],
        fallback_to_en: false,
        ...row,
      },
      media: new Map([media(P1, own), media(P2, own)]),
      storyConsents: [partner(1), partner(2)],
      ...overrides,
    });

  test('a clean story passes', () => {
    expect(codes(story())).toEqual([]);
  });

  test('Q1: only in a locale the couple agreed to', () => {
    expect(codes(story({ locale: 'pcm', native_reviewed_by: 'x' }))).toEqual(['8:story_locale']);
    expect(codes(story({ locale: 'fr' }))).toEqual([]);
  });

  test('Q2: both partners approved this text version, neither withdrawn', () => {
    expect(codes(story({ approved_text_version: null }))).toEqual(['8:story_text']);
    expect(
      codes(story({}, { storyConsents: [partner(1), partner(2, { textApprovedVersion: 2 })] })),
    ).toEqual(['8:story_text']);
    expect(
      codes(story({}, { storyConsents: [partner(1), partner(2, { confirmedAt: null })] })),
    ).toEqual(['8:story_text']);
    expect(codes(story({}, { storyConsents: [partner(1)] }))).toEqual(['8:story_text']);
    expect(
      codes(story({}, { storyConsents: [partner(1), partner(2, { withdrawnAt: new Date() })] })),
    ).toEqual(['8:story_text']);
  });

  test("Q3: the image and photos are the couple's own: an image, owned, with its consent", () => {
    const with_ = (id: string, values: Partial<MediaFacts>) =>
      story(
        {},
        { media: new Map([media(P1, own), media(P2, own), media(id, { ...own, ...values })]) },
      );
    expect(codes(with_(P1, { kind: 'illustration' }))).toEqual(['8:story_media']);
    expect(codes(with_(P2, { licence: 'commercial' }))).toEqual(['8:story_media']);
    // No consent reference: rule 6 (a person's photo) and rule 8 both refuse it.
    expect(codes(with_(P2, { consentRef: null }))).toEqual(['6:media_consent', '8:story_media']);
  });

  test("P-1187 (rules b, c): photo_ids name only the story's promoted photos, released by the couple", () => {
    const STORY = '0190a000-0000-7000-8000-0000000000b1';
    const OTHER = '0190a000-0000-7000-8000-0000000000b2';
    const released = { licence: 'model_release', consentRef: 'release-1' };
    const photo = (values: Partial<MediaFacts>) =>
      story({ id: STORY }, { media: new Map([media(P1, own), media(P2, values)]) });
    // Promoted for this story, under the couple's release: passes.
    expect(codes(photo({ ...released, sourceStoryId: STORY }))).toEqual([]);
    expect(codes(photo({ ...own, sourceStoryId: STORY }))).toEqual([]);
    // Not promoted, or promoted for another story: refused on its path.
    expect(codes(photo({ ...own }))).toEqual(['8:photo_not_promoted']);
    // A model release accepted only on a promoted story photo (coordinator, 28 Dec 2026): one
    // without source_story_id is not the couple's own photo either.
    expect(codes(photo({ ...released, sourceStoryId: null }))).toEqual([
      '8:story_media',
      '8:photo_not_promoted',
    ]);
    expect(codes(photo({ ...released }))).toEqual(['8:story_media', '8:photo_not_promoted']);
    expect(codes(photo({ ...released, sourceStoryId: OTHER }))).toEqual(['8:photo_not_promoted']);
    // The story's image is not a photo: a model release is not the couple's own image there.
    expect(
      codes(
        story(
          { id: STORY, photo_ids: [] },
          { media: new Map([media(P1, { ...released, sourceStoryId: STORY })]) },
        ),
      ),
    ).toEqual(['8:story_media']);
  });

  test("#851: the couple's names show only with their first_names scope", () => {
    expect(codes(story({ couple_display_names: 'Ada and Tunde' }))).toEqual(['8:story_names']);
    expect(
      codes(
        story({
          couple_display_names: 'Ada and Tunde',
          consent_scopes: ['text', 'photos'],
        }),
      ),
    ).toEqual(['8:story_names']);
    expect(
      codes(
        story({
          couple_display_names: 'Ada and Tunde',
          consent_scopes: ['text', 'photos', 'first_names'],
        }),
      ),
    ).toEqual([]);
    expect(codes(story({ couple_display_names: '' }))).toEqual([]);
    expect(codes(story({ couple_display_names: null }))).toEqual([]);
  });

  test("rule 11 reads a story's pull quote and a job's lists", () => {
    const banned = 'renews';
    expect(codes(story({ pull_quote: `Black Badge ${banned} monthly` }))).not.toEqual([]);
    const job = base({
      table: 'careers_jobs',
      sections: undefined,
      row: { closes_at: '2027-01-01 00:00:00+00', requirements: [`A Black Badge that ${banned}`] },
    });
    expect(validatePublish(job).some((i) => i.rule === 11 && i.path === 'requirements.0')).toBe(
      true,
    );
  });

  test('rule 12 (Q4): a closing time already passed, or one that does not read, is refused', () => {
    const job = (closes_at: unknown) =>
      base({ table: 'careers_jobs', sections: undefined, row: { closes_at } });
    expect(codes(job('2026-12-15 12:00:00+00'))).toEqual(['12:job_closed']);
    expect(codes(job('not a time'))).toEqual(['12:job_closed']);
    expect(codes(job('2026-12-15 12:00:01+00'))).toEqual([]);
  });

  test('rule 17 (Q5): figures need a finance sign-off; other kinds do not', () => {
    const doc = (row: Record<string, unknown>) =>
      base({
        table: 'investor_documents',
        sections: undefined,
        row: { visibility: 'public', title: 'Q4', ...row },
        approver: { legal: true, safety: false },
      });
    for (const kind of ['financials', 'cap_table', 'report', 'deck', 'dd_pack']) {
      expect({ kind, codes: codes(doc({ kind })) }).toEqual({
        kind,
        codes: ['17:finance_signoff'],
      });
      expect(codes(doc({ kind, finance_signoff_by: 'admin' }))).toEqual([]);
    }
    expect(codes(doc({ kind: 'update' }))).toEqual([]);
    expect(codes(doc({ kind: 'faq' }))).toEqual([]);
    // Rule 9 still wants a legal approver for any investor document.
    expect(
      codes({ ...doc({ kind: 'update' }), approver: { legal: false, safety: false } }),
    ).toEqual(['9:legal_review']);
  });

  test('rule 17 (Q6): a gated document uses internal-only media; a public one may not', () => {
    const doc = (visibility: string, internalOnly: boolean) =>
      base({
        table: 'investor_documents',
        sections: undefined,
        row: { kind: 'update', visibility, file_id: P1, attachment_ids: [P2] },
        approver: { legal: true, safety: false },
        media: new Map([media(P1, { internalOnly }), media(P2, { internalOnly })]),
      });
    expect(codes(doc('gated', false))).toEqual(['17:gated_media_public', '17:gated_media_public']);
    expect(validatePublish(doc('gated', false)).map((i) => i.path)).toEqual([
      'file_id',
      'attachment_ids.0',
    ]);
    expect(codes(doc('gated', true))).toEqual([]);
    expect(codes(doc('public', false))).toEqual([]);
  });
});
