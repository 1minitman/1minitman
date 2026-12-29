import { bannedTermsIn, CMS_INVESTOR_FIGURE_KINDS } from '@1minitman/contracts';
import {
  blockIssues,
  contentIssue,
  sectionIssues,
  type ContentIssue,
  type SectionForCheck,
} from './content';

/*
 * The publish validator (MOD-15-API-03, P-0574; TRX-359; plan §4.3 rules 3–13, 16 and 17). Pure: the
 * store gathers the facts of the row being published, these decide. A publish is refused (422)
 * with every issue found, each tagged with its rule. Rules the database already enforces (the
 * workflow and native review of rule 2–3, the media CHECKs of rule 6, the redirect chain trigger
 * of rule 13) are not repeated here; their refusals map as in `content.ts`.
 */

export interface ValidatorIssue extends ContentIssue {
  rule: number;
}

/** A `media_library` row as the validator needs it [SQL]. */
export interface MediaFacts {
  id: string;
  kind: string;
  decorative: boolean;
  altTextKey: string | null;
  consentRef: string | null;
  isRealMemberOrModel: boolean;
  expiresAt: Date | null;
  archivedAt: Date | null;
  /** `status = 'ready'` (0237, P-0769): the upload passed its complete check. */
  ready: boolean;
  /**
   * `processed_at` is set (0255, P-0857): `cms.media.process` re-encoded it (metadata stripped,
   * renditions made) or re-checked its signature. Images and illustrations publish only then.
   */
  processed: boolean;
  /**
   * P-1054 (TRX-830, M9): the file has a cleaned copy (`renditions` not empty). A video publishes on
   * the public site only then; nothing makes one yet (GAP-MOD04-04). Absent: read as not sanitised.
   */
  sanitised?: boolean;
  /** `licence` [SQL]: a story's photos are the couple's own (`owned`; P-0855, Q3). */
  licence?: string;
  /** `internal_only`: never on the public CDN; a gated investor file must be (P-0855, Q6). */
  internalOnly?: boolean;
  /**
   * `source_story_id` (0344, P-1187): the story the item was promoted for from its share's
   * photos. A story's photo_ids name only its own promoted items (rule b). Absent: none.
   */
  sourceStoryId?: string | null;
}

/** One partner's confirmation of a story (`story_consents` [SQL]; P-0855). */
export interface StoryConsentFacts {
  partnerNo: number;
  confirmedAt: Date | null;
  textApprovedVersion: number | null;
  withdrawnAt: Date | null;
}

/** The kinds re-encoded into renditions by `cms.media.process` (P-0857, TRX-631). */
export const PROCESSED_MEDIA_KINDS: ReadonlySet<string> = new Set(['image', 'illustration']);

/**
 * P-1054 (TRX-830, M9; coordinator ruling 3, 26 Dec 2026): kinds the public site shows only once a
 * cleaned copy exists, since the original may carry metadata (a video's GPS and device). Documents,
 * investor documents included, still publish as they are.
 */
export const SANITISED_MEDIA_KINDS: ReadonlySet<string> = new Set(['video']);

/** A section of the page being published, with the block it shows. */
export interface SectionFacts {
  surface: string;
  kind: string | null;
  content: unknown;
  /** The referenced block has a live publish snapshot; null for inline content. */
  blockLive: boolean | null;
}

export interface PublishFacts {
  table: string;
  row: Record<string, unknown>;
  /** A page's sections; absent for other tables. */
  sections?: readonly SectionFacts[];
  /** Every media row the content names, by id (a missing id is a missing row). */
  media: ReadonlyMap<string, MediaFacts>;
  /** What the approver may approve (rule 9). */
  approver: { legal: boolean; safety: boolean };
  /** `offers.enabled` (rule 10, OD-01). */
  offersEnabled: boolean;
  /** For a pcm or fr row falling back to English: its en row is published (rule 3). */
  enFallbackPublished: boolean;
  /** The list prices in USD cents, from `v_public_plan_prices` (rule 11). */
  pricesUsdCents: readonly number[];
  /** `discovery.daily_cap.basic`, `.verified_free` and `intro.window_hours` (rule 11). */
  caps: { basic: number; verifiedFree: number; introHours: number };
  now: Date;
  /** `cms.press.link_check_max_age_days` (rule 16; P-0854); 7 when absent. */
  linkCheckMaxAgeDays?: number;
  /** A journal article's author's photo, a consented person (rule 6; P-0854). */
  authorPhotoId?: string | null;
  /** A story's partner confirmations (rule 8; P-0855). */
  storyConsents?: readonly StoryConsentFacts[];
}

const issue = (rule: number, path: string, reason: string, message: string): ValidatorIssue => ({
  ...contentIssue(path, reason, message),
  rule,
});

/** Every string in a value, with its path. */
const stringsIn = (value: unknown, path: string, out: { path: string; text: string }[] = []) => {
  if (typeof value === 'string') out.push({ path, text: value });
  else if (Array.isArray(value)) value.forEach((v, i) => stringsIn(v, `${path}.${i}`, out));
  else if (value && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) stringsIn(v, `${path}.${key}`, out);
  }
  return out;
};

/** The block kinds and content the row puts on the site: a block, or a page's sections. */
const contentsOf = (
  facts: PublishFacts,
): { kind: string; content: unknown; path: string; inline: boolean }[] => {
  if (facts.table === 'site_blocks') {
    return [
      { kind: String(facts.row.kind), content: facts.row.content, path: 'content', inline: true },
    ];
  }
  // A journal article's body: block kinds of `CMS_JOURNAL_BODY_KINDS`, checked as inline (P-0854).
  if (facts.table === 'journal_articles') {
    const body = Array.isArray(facts.row.body) ? (facts.row.body as unknown[]) : [];
    return body.flatMap((part, i) => {
      const { kind, content } = (part ?? {}) as { kind?: unknown; content?: unknown };
      return typeof kind === 'string'
        ? [{ kind, content, path: `body.${i}.content`, inline: true }]
        : [];
    });
  }
  return (facts.sections ?? []).flatMap((s, i) =>
    s.kind
      ? [{ kind: s.kind, content: s.content, path: `sections.${i}`, inline: s.blockLive === null }]
      : [],
  );
};

/** The texts a visitor reads: content strings and, for a page, its own text fields. */
const textsOf = (facts: PublishFacts) => {
  const texts = contentsOf(facts).flatMap((c) => stringsIn(c.content, c.path));
  for (const field of [
    'title',
    'seo_title',
    'seo_description',
    'breadcrumb_label',
    'summary',
    'body_md',
    // A29 collections (P-0854): an FAQ, a press item, a journal article.
    'question',
    'answer_md',
    'outlet',
    'excerpt',
    // Stories, careers and investors (P-0855).
    'pull_quote',
    'couple_display_names',
    'team',
    'location',
    'description_md',
  ]) {
    const value = facts.row[field];
    if (typeof value === 'string') texts.push({ path: field, text: value });
  }
  // A job's lists (P-0855): each item is read on the site.
  for (const field of [
    'responsibilities',
    'requirements',
    'nice_to_have',
    'benefits',
    'hiring_process',
  ]) {
    if (Array.isArray(facts.row[field])) texts.push(...stringsIn(facts.row[field], field));
  }
  const seo = facts.row.seo;
  if (seo && typeof seo === 'object') {
    for (const field of ['title', 'description', 'breadcrumb_label']) {
      const value = (seo as Record<string, unknown>)[field];
      if (typeof value === 'string') texts.push({ path: `seo.${field}`, text: value });
    }
  }
  return texts;
};

// Rule 3: a pcm or fr row falling back to English needs its English row published.
export const rule3 = (facts: PublishFacts): ValidatorIssue[] =>
  (facts.row.locale === 'pcm' || facts.row.locale === 'fr') &&
  facts.row.fallback_to_en === true &&
  !facts.enFallbackPublished
    ? [
        issue(
          3,
          'fallback_to_en',
          'fallback_missing',
          'The English row of this translation group is not published',
        ),
      ]
    : [];

/** True when a text holds an HTML tag (`<` then a letter, `/` or `!`). */
const hasHtml = (text: string): boolean => {
  for (let i = 0; i < text.length - 1; i += 1) {
    if (text[i] !== '<') continue;
    const next = text[i + 1]!;
    if (
      next === '/' ||
      next === '!' ||
      (next >= 'a' && next <= 'z') ||
      (next >= 'A' && next <= 'Z')
    ) {
      return true;
    }
  }
  return false;
};

// Rule 4: content within its schema (limits, links) and no raw HTML in any text.
export const rule4 = (facts: PublishFacts): ValidatorIssue[] => [
  // A referenced block was checked when it was published; inline content is checked here.
  ...contentsOf(facts)
    .filter((c) => c.inline)
    .flatMap((c) => blockIssues(c.kind, c.content, c.path).map((i) => ({ ...i, rule: 4 }))),
  ...textsOf(facts)
    .filter((t) => hasHtml(t.text))
    .map((t) => issue(4, t.path, 'raw_html', 'No raw HTML in text')),
];

// Rule 5 (and the published-blocks rule): sections as on save, and every block they name is live.
export const rule5 = (facts: PublishFacts): ValidatorIssue[] => {
  if (!facts.sections) return [];
  const checked: SectionForCheck[] = facts.sections.map((s) => ({
    surface: s.surface,
    kind: s.kind,
  }));
  return [
    ...sectionIssues(checked).map((i) => ({ ...i, rule: 5 })),
    ...facts.sections.flatMap((s, i) =>
      s.blockLive === false
        ? [issue(5, `sections.${i}.block_id`, 'block_not_published', 'The block is not published')]
        : [],
    ),
  ];
};

/** The content fields that name a media row, and those that must show a consented person. */
const MEDIA_KEYS = new Set([
  'illustration',
  'photo',
  'media',
  'mockup',
  'device_mockup',
  'assets',
  'image',
  'logo',
]);
const CONSENTED_PARENTS = new Set(['member_cards', 'tiles', 'people']);

const mediaRefsOf = (
  value: unknown,
  path: string,
  parent: string | null,
  out: { id: string; path: string; consented: boolean }[] = [],
) => {
  if (Array.isArray(value)) value.forEach((v, i) => mediaRefsOf(v, `${path}.${i}`, parent, out));
  else if (value && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) {
      if (MEDIA_KEYS.has(key)) {
        for (const [i, id] of (Array.isArray(v) ? v : [v]).entries()) {
          if (typeof id === 'string') {
            out.push({
              id,
              path: Array.isArray(v) ? `${path}.${key}.${i}` : `${path}.${key}`,
              consented: parent !== null && CONSENTED_PARENTS.has(parent),
            });
          }
        }
      } else mediaRefsOf(v, `${path}.${key}`, key, out);
    }
  }
  return out;
};

/**
 * The media a collection row names in its own columns (P-0854): a journal article's hero image,
 * its author's photo (a person, so consented) and its SEO image; a press item's file, logo and
 * attachments and its SEO image.
 */
const storyPhotoIds = (row: Record<string, unknown>): unknown[] =>
  Array.isArray(row.photo_ids) ? row.photo_ids : [];

const collectionMediaRefs = (facts: PublishFacts) => {
  const row = facts.row;
  const refs: { id: string; path: string; consented: boolean }[] = [];
  const add = (value: unknown, path: string, consented = false) => {
    if (typeof value === 'string') refs.push({ id: value, path, consented });
  };
  if (facts.table === 'journal_articles') {
    add(row.hero_image_id, 'hero_image_id');
    add(facts.authorPhotoId, 'author_id', true);
  }
  if (facts.table === 'press_items' || facts.table === 'investor_documents') {
    add(row.file_id, 'file_id');
    add(row.logo_id, 'logo_id');
    (Array.isArray(row.attachment_ids) ? row.attachment_ids : []).forEach((id, i) =>
      add(id, `attachment_ids.${i}`),
    );
  }
  // A story's image and photos show the couple: each needs its consent (P-0855).
  if (facts.table === 'stories') {
    add(row.image_id, 'image_id', true);
    storyPhotoIds(row).forEach((id, i) => add(id, `photo_ids.${i}`, true));
  }
  if (facts.table !== 'site_pages' && facts.table !== 'site_blocks' && facts.table !== 'faqs') {
    const seo = (row.seo ?? {}) as Record<string, unknown>;
    add(seo.og_image, 'seo.og_image');
  }
  return refs;
};

// Rule 6: every media row the content names exists, is ready (P-0769), is current, has alt text or
// is decorative, and a photo of a member, tile or team person has a consent reference.
export const rule6 = (facts: PublishFacts): ValidatorIssue[] => {
  const refs = contentsOf(facts).flatMap((c) => mediaRefsOf(c.content, c.path, null));
  if (typeof facts.row.og_image_id === 'string')
    refs.push({ id: facts.row.og_image_id, path: 'og_image_id', consented: false });
  refs.push(...collectionMediaRefs(facts));
  return refs.flatMap((ref) => {
    const media = facts.media.get(ref.id);
    if (!media) return [issue(6, ref.path, 'media_missing', 'No such media')];
    const out: ValidatorIssue[] = [];
    // P-0769 (Q1): only an upload that passed its complete check publishes.
    if (!media.ready) {
      out.push(issue(6, ref.path, 'media_not_ready', 'The media upload is not finished'));
    } else if (PROCESSED_MEDIA_KINDS.has(media.kind) && !media.processed) {
      // P-0857 (TRX-631, coordinator ruling A): no renditions, nothing for the site to serve. Until
      // the owner's media provider exists (GAP-MOD04-04), production never processes an image.
      out.push(
        issue(6, ref.path, 'media_unprocessed', 'The image has not been processed for the website'),
      );
    } else if (
      SANITISED_MEDIA_KINDS.has(media.kind) &&
      media.sanitised !== true &&
      facts.table !== 'investor_documents'
    ) {
      // P-1054 (M9): the public site never serves a video whose metadata was not stripped.
      out.push(
        issue(
          6,
          ref.path,
          'media_unsanitised',
          'The video has not been cleaned for the website (its metadata may show where it was made)',
        ),
      );
    }
    if (media.archivedAt || (media.expiresAt && media.expiresAt <= facts.now)) {
      out.push(
        issue(
          6,
          ref.path,
          'media_expired',
          'The media is archived or its licence or consent expired',
        ),
      );
    }
    if (
      ['image', 'illustration', 'svg'].includes(media.kind) &&
      !media.decorative &&
      !media.altTextKey
    ) {
      out.push(issue(6, ref.path, 'media_alt', 'Alt text, or marked decorative'));
    }
    if (ref.consented && !media.consentRef) {
      out.push(
        issue(6, ref.path, 'media_consent', 'A photo of a person needs a consent reference'),
      );
    }
    return out;
  });
};

// Rule 7: a sourced figure names its source and a date that has passed (stale ones are hidden at
// build, not refused).
export const rule7 = (facts: PublishFacts): ValidatorIssue[] =>
  contentsOf(facts).flatMap((c) => {
    const stats =
      (c.content as { proof_stats?: { source?: string; as_of?: string }[] } | null)?.proof_stats ??
      [];
    return stats.flatMap((stat, i) =>
      !stat.source || !stat.as_of || new Date(stat.as_of) > facts.now
        ? [
            issue(
              7,
              `${c.path}.proof_stats.${i}`,
              'stat_unsourced',
              'A figure needs a source and a past as_of date',
            ),
          ]
        : [],
    );
  });

// Rule 8: a story publishes with both partners' consent, active, with its reference; only in a
// locale the couple agreed to (Q1); only the text version both partners approved (Q2); its
// image and photos only the couple's own photos, never an illustration or a stock image (Q3;
// coordinator rulings of 23 Dec 2026, P-0855); and their names only with `first_names` (#851).
export const rule8 = (facts: PublishFacts): ValidatorIssue[] => {
  if (facts.table !== 'stories') return [];
  const row = facts.row;
  const out: ValidatorIssue[] = [];
  if (!(row.consent_status === 'active' && row.both_consented_at && row.consent_ref)) {
    out.push(
      issue(
        8,
        'consent_status',
        'story_consent',
        'Both partners confirmed, consent active and a consent reference',
      ),
    );
  }
  // Their names show only with the couple's `first_names` scope, as photos need `photos` (ruling
  // on #851's hold, 23 Dec 2026). The scopes are the couple's: the consent flow sets them only
  // once both partners agreed.
  const scopes = Array.isArray(row.consent_scopes) ? (row.consent_scopes as unknown[]) : [];
  if (
    typeof row.couple_display_names === 'string' &&
    row.couple_display_names.trim() !== '' &&
    !scopes.includes('first_names')
  ) {
    out.push(
      issue(
        8,
        'couple_display_names',
        'story_names',
        'The couple did not agree to their names being shown',
      ),
    );
  }
  const locales = Array.isArray(row.consented_locales) ? row.consented_locales : [];
  if (!locales.includes(row.locale)) {
    out.push(
      issue(8, 'consented_locales', 'story_locale', 'The couple did not agree to this locale'),
    );
  }
  const approved = row.approved_text_version ?? null;
  const partners = (facts.storyConsents ?? []).filter((p) => p.withdrawnAt === null);
  const bothApproved =
    approved !== null &&
    partners.length >= 2 &&
    partners.every((p) => p.confirmedAt !== null && p.textApprovedVersion === Number(approved));
  if (!bothApproved) {
    out.push(
      issue(8, 'approved_text_version', 'story_text', 'Both partners approved this text version'),
    );
  }
  const refs: { id: unknown; path: string; photo: boolean }[] = [
    { id: row.image_id, path: 'image_id', photo: false },
    ...storyPhotoIds(row).map((id, i) => ({ id, path: `photo_ids.${i}`, photo: true })),
  ];
  for (const ref of refs) {
    if (typeof ref.id !== 'string') continue;
    const media = facts.media.get(ref.id);
    // A missing row is rule 6's issue.
    if (!media) continue;
    // P-1187 (TRX-961, rule c; narrowed by the coordinator, 28 Dec 2026): only a promoted story
    // photo (source_story_id set) carries the couple's release as a model release
    // (`model_release`, model_release_ref = the story's consent_ref). Any other model-release item
    // is not the couple's own photo; the image stays `owned` only.
    const promoted = ref.photo && Boolean(media.sourceStoryId);
    const licences = promoted ? ['owned', 'model_release'] : ['owned'];
    if (media.kind !== 'image' || !licences.includes(media.licence ?? '') || !media.consentRef) {
      out.push(
        issue(
          8,
          ref.path,
          'story_media',
          "The couple's own photo: an image, owned or released, with its consent reference",
        ),
      );
    }
    // Rule b (P-1187): photo_ids name only photos promoted for this story from its share.
    if (ref.photo && (media.sourceStoryId ?? null) !== (row.id ?? null)) {
      out.push(
        issue(
          8,
          ref.path,
          'photo_not_promoted',
          "Not a photo promoted from this story's share (POST /cms/stories/{id}/photos)",
        ),
      );
    }
  }
  return out;
};

/** Page and block kinds whose approver needs `content.review_legal` or `content.review_safety`. */
const PRICE_KINDS = [
  'plans_teaser',
  'plan_cards',
  'plan_compare_table',
  'billing_facts',
  'black_badge_explainer',
];
const LEGAL_TEMPLATES = ['plans', 'offer', 'legal', 'investors'];

// Rule 9: pages with prices, legal wrappers and investor pages need a legal reviewer; safety
// pages, safety articles and emergency numbers a safety reviewer.
export const rule9 = (facts: PublishFacts): ValidatorIssue[] => {
  const kinds = contentsOf(facts).map((c) => c.kind);
  const row = facts.row;
  const legal =
    LEGAL_TEMPLATES.includes(String(row.template)) ||
    row.page_type === 'legal_wrapper' ||
    (row.legal_kind ?? null) !== null ||
    facts.table === 'investor_documents' ||
    // An article marked for a medical or legal review (P-0854, Q3): its approver is its reviewer.
    (facts.table === 'journal_articles' && row.medical_or_legal_review === true) ||
    kinds.some((k) => PRICE_KINDS.includes(k));
  const safety =
    row.template === 'safety' ||
    kinds.includes('emergency_numbers') ||
    (facts.table === 'journal_articles' && row.requires_ts_review === true);
  return [
    ...(legal && !facts.approver.legal
      ? [issue(9, 'approved_by', 'legal_review', 'Needs a content.review_legal approver')]
      : []),
    ...(safety && !facts.approver.safety
      ? [issue(9, 'approved_by', 'safety_review', 'Needs a content.review_safety approver')]
      : []),
  ];
};

const PRIZE_WORDS = ['prize draw', 'lottery', 'sweepstake'];

// Rule 10: no offer content while offers are off, and no prize draw, lottery or sweepstake ever.
export const rule10 = (facts: PublishFacts): ValidatorIssue[] => {
  const out: ValidatorIssue[] = [];
  if (!facts.offersEnabled) {
    const offer =
      facts.row.template === 'offer' ||
      facts.row.legal_kind === 'offer_terms' ||
      // An FAQ about the offer (P-0854).
      (facts.table === 'faqs' &&
        Array.isArray(facts.row.topics) &&
        (facts.row.topics as unknown[]).includes('offer')) ||
      contentsOf(facts).some((c) => {
        const content = (c.content ?? {}) as Record<string, unknown>;
        return (
          c.kind === 'offer_claim' ||
          content.offer_teaser !== undefined ||
          content.offer_ref !== undefined
        );
      });
    if (offer)
      out.push(issue(10, 'content', 'offers_disabled', 'Offers are off (offers.enabled = false)'));
  }
  for (const t of textsOf(facts)) {
    const lower = t.text.toLowerCase();
    if (PRIZE_WORDS.some((w) => lower.includes(w)))
      out.push(issue(10, t.path, 'prize_content', 'No prize draw, lottery or sweepstake'));
  }
  return out;
};

/** `$n.nn` amounts in a text, in cents. */
const pricesIn = (text: string): number[] => {
  const out: number[] = [];
  for (let i = text.indexOf('$'); i >= 0; i = text.indexOf('$', i + 1)) {
    let j = i + 1;
    while (j < text.length && text[j]! >= '0' && text[j]! <= '9') j += 1;
    if (j === i + 1 || text[j] !== '.' || !/^\d\d$/.test(text.slice(j + 1, j + 3))) continue;
    out.push(Number(text.slice(i + 1, j)) * 100 + Number(text.slice(j + 1, j + 3)));
  }
  return out;
};

/** The whole numbers that come just before a phrase (`25 specs a day`). */
const numbersBefore = (lower: string, phrase: string): number[] => {
  const out: number[] = [];
  for (let at = lower.indexOf(phrase); at >= 0; at = lower.indexOf(phrase, at + 1)) {
    let end = at;
    while (end > 0 && lower[end - 1] === ' ') end -= 1;
    let start = end;
    while (start > 0 && lower[start - 1]! >= '0' && lower[start - 1]! <= '9') start -= 1;
    if (start < end) out.push(Number(lower.slice(start, end)));
  }
  return out;
};

// Rule 11: the banned terms (one list with the CI scan), and the claims that must match
// configuration: a price not in the price list, a daily cap or intro window that differs, a
// Black Badge said to renew, the deferred live phone check.
export const rule11 = (facts: PublishFacts): ValidatorIssue[] =>
  textsOf(facts).flatMap((t) => {
    const out: ValidatorIssue[] = [];
    const lower = t.text.toLowerCase();
    for (const source of bannedTermsIn(t.text))
      out.push(issue(11, t.path, 'banned_term', `A banned term (${source})`));
    if (lower.includes('black badge') && lower.includes('renew')) {
      out.push(issue(11, t.path, 'badge_renews', 'The Black Badge never renews'));
    }
    if (lower.includes('live phone check'))
      out.push(issue(11, t.path, 'live_phone_check', 'Not at launch (OD-06)'));
    for (const cents of pricesIn(t.text)) {
      if (!facts.pricesUsdCents.includes(cents))
        out.push(issue(11, t.path, 'unknown_price', 'A price not in the price list'));
    }
    for (const n of numbersBefore(lower, 'specs a day')) {
      if (n !== facts.caps.basic && n !== facts.caps.verifiedFree) {
        out.push(issue(11, t.path, 'cap_mismatch', 'A daily cap that differs from configuration'));
      }
    }
    for (const n of [
      ...numbersBefore(lower, 'hours to start'),
      ...numbersBefore(lower, '-hour intro'),
      ...numbersBefore(lower, ' hour intro'),
    ]) {
      if (n !== facts.caps.introHours)
        out.push(
          issue(
            11,
            t.path,
            'intro_window_mismatch',
            'An intro window that differs from configuration',
          ),
        );
    }
    return out;
  });

// Rule 12: a job publishes with its closing date, still ahead (Q4, P-0855).
export const rule12 = (facts: PublishFacts): ValidatorIssue[] => {
  if (facts.table !== 'careers_jobs') return [];
  if (!facts.row.closes_at)
    return [issue(12, 'closes_at', 'job_closes_at', 'A job needs closes_at')];
  const closes = new Date(facts.row.closes_at as string | Date).getTime();
  return Number.isFinite(closes) && closes > facts.now.getTime()
    ? []
    : [issue(12, 'closes_at', 'job_closed', 'The closing time has passed')];
};

const DAY_MS = 86_400_000;

// Rule 16: a coverage item publishes only with a working https link, checked recently enough
// (`cms.press.link_check_max_age_days`; P-0854, Q1).
export const rule16 = (facts: PublishFacts): ValidatorIssue[] => {
  if (facts.table !== 'press_items' || facts.row.kind !== 'coverage') return [];
  const status = Number(facts.row.link_status ?? 0);
  if (!(status >= 200 && status < 400 && String(facts.row.url ?? '').startsWith('https://'))) {
    return [
      issue(
        16,
        'link_status',
        'coverage_link',
        'The coverage link must answer (2xx or 3xx) over https',
      ),
    ];
  }
  const checked = facts.row.link_checked_at;
  const checkedAt = checked ? new Date(checked as string | Date).getTime() : Number.NaN;
  const maxAgeMs = (facts.linkCheckMaxAgeDays ?? 7) * DAY_MS;
  return Number.isFinite(checkedAt) && facts.now.getTime() - checkedAt <= maxAgeMs
    ? []
    : [
        issue(
          16,
          'link_checked_at',
          'coverage_link_stale',
          `The link was last checked more than ${facts.linkCheckMaxAgeDays ?? 7} days ago`,
        ),
      ];
};

// Rule 17: an investor document with figures publishes only after a finance sign-off (Q5); a
// gated one's file and attachments are internal-only media, never on the public CDN (Q6; P-0855).
export const rule17 = (facts: PublishFacts): ValidatorIssue[] => {
  if (facts.table !== 'investor_documents') return [];
  const row = facts.row;
  const out: ValidatorIssue[] = [];
  if (
    (CMS_INVESTOR_FIGURE_KINDS as readonly string[]).includes(String(row.kind)) &&
    !row.finance_signoff_by
  ) {
    out.push(
      issue(17, 'finance_signoff_by', 'finance_signoff', 'Its figures need a finance sign-off'),
    );
  }
  if (row.visibility === 'gated') {
    const refs: { id: unknown; path: string }[] = [
      { id: row.file_id, path: 'file_id' },
      ...(Array.isArray(row.attachment_ids) ? (row.attachment_ids as unknown[]) : []).map(
        (id, i) => ({ id, path: `attachment_ids.${i}` }),
      ),
    ];
    for (const ref of refs) {
      if (typeof ref.id !== 'string') continue;
      const media = facts.media.get(ref.id);
      if (media && media.internalOnly !== true) {
        out.push(
          issue(17, ref.path, 'gated_media_public', 'A gated document uses internal-only media'),
        );
      }
    }
  }
  return out;
};

/** Every rule the validator runs, in order. */
export const RULES = [
  rule3,
  rule4,
  rule5,
  rule6,
  rule7,
  rule8,
  rule9,
  rule10,
  rule11,
  rule12,
  rule16,
  rule17,
];

/** The issues that refuse a publish; none means it may go ahead. */
export const validatePublish = (facts: PublishFacts): ValidatorIssue[] =>
  RULES.flatMap((rule) => rule(facts));
