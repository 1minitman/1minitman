import { z } from 'zod';
import { boundedText } from './text';

/*
 * CMS block content (MOD-15-API-01, P-0570; TRX-355; REP-036: the schemas live here, not in a
 * separate package). One schema per `site_blocks.kind`: the admin API validates `content` with it
 * on every write, and the same schemas are exported as JSON Schema for the admin form generator and
 * the website build (`cmsBlockJsonSchemas`). Field names, types and limits come from [WEB §6.3]
 * and the module each block belongs to (cited per block); a block row holds one locale, so a field
 * marked (L) there is a plain string here.
 *
 * Rulings of 15 Dec 2026 (`api-coordinator`): `rich_text.body` is Markdown, rendered with raw HTML
 * disabled and sanitised; `emergency_numbers` takes an optional country list (empty: every
 * country); `values_list` items are a title and a body. Kinds [WEB §6.3] does not define
 * (GAP-MOD15-20) and the 12 legacy kinds are refused on write, never passed through: a permissive
 * schema would let unvalidated content publish.
 */

/** Text as typed in the admin: trimmed, NFC, counted in code points (1MM-STD-21). */
const text = (max?: number) => boundedText({ min: 1, ...(max !== undefined ? { max } : {}) });
const optionalText = (max?: number) => text(max).optional();
const longText = (max?: number) =>
  boundedText({ min: 1, multiline: true, ...(max !== undefined ? { max } : {}) });

/** True when the text holds a backslash, whitespace or a control character. */
const hasUnsafeCharacter = (value: string): boolean => {
  for (const character of value) {
    const code = character.codePointAt(0)!;
    if (character === '\\' || code <= 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
    if (/\s/u.test(character)) return true;
  }
  return false;
};

/**
 * An https URL a visitor may be sent to: written `https://` and a host, it parses, and it carries
 * no credentials.
 */
export const isHttpsUrl = (value: string): boolean => {
  // As typed, not as the parser would repair it (`https:///x` and `HTTPS:x` parse to a host).
  if (!value.startsWith('https://') || value[8] === '/' || hasUnsafeCharacter(value)) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === 'https:' &&
    url.hostname.length > 0 &&
    url.username === '' &&
    url.password === ''
  );
};

/**
 * A path on this site: it starts with one `/` (never `//` or `/\`, which a browser reads as
 * another host) and has no backslash, whitespace or control character.
 */
export const isInternalPath = (value: string): boolean =>
  value.startsWith('/') && value[1] !== '/' && value[1] !== '\\' && !hasUnsafeCharacter(value);

/** A link target: an internal path or an https URL ([WEB §6.4] rule 2). */
export const LinkTargetSchema = z
  .string()
  .min(1)
  .refine((value) => isInternalPath(value) || isHttpsUrl(value), {
    message: 'An internal path or an https URL',
  })
  .meta({ id: 'CmsLinkTarget' });

/** A `media_library` row [SQL]. */
const MediaRef = z.uuid();
/** A labelled link {label, target}. */
const link = (labelMax?: number) =>
  z.strictObject({ label: text(labelMax), target: LinkTargetSchema });

/** [WEB W07] variants of the shared store CTA. */
export const STORE_CTA_VARIANTS = ['button', 'badges', 'qr', 'panel'] as const;
const StoreCtaVariant = z.enum(STORE_CTA_VARIANTS);

/** The plans a block may name [WEB W12]. */
export const CMS_PLAN_KEYS = ['free', 'premium', 'gold'] as const;

/** `faqs.topics` [SQL], used as an FAQ block's topic filter [WEB W16]. */
export const CMS_FAQ_TOPICS = [
  'home',
  'plans',
  'safety',
  'download',
  'offer',
  'how_it_works',
] as const;

/** [WEB W36] newsletter topics. */
export const CMS_NEWSLETTER_TOPICS = [
  'product_news',
  'city_launches',
  'safety_tips',
  'circle',
  'investor_updates',
] as const;

/** [WEB §6.3] `form_embed.form_key`. */
export const CMS_FORM_KEYS = [
  'contact',
  'safety_report',
  'press',
  'investor',
  'story',
  'circle_interest',
  'accessibility',
] as const;

/** A sourced figure: shown only with a source and a date ([WEB W09], [WEB §6.4] rule 5). */
const SourcedStat = z.strictObject({
  label: text(),
  value: text(),
  source: text(),
  as_of: z.iso.date(),
});

// [WEB W08] hero_promise.
const HeroPromise = z
  .strictObject({
    eyebrow: optionalText(24),
    headline: text(40),
    subhead: text(110),
    cta: z.strictObject({
      mobile: StoreCtaVariant.default('button'),
      desktop: StoreCtaVariant.default('qr'),
    }),
    secondary_link: link(24).optional(),
    visual_mode: z.enum(['illustration', 'member_cards']),
    illustration: MediaRef.optional(),
    member_cards: z
      .array(
        z.strictObject({
          photo: MediaRef,
          first_name: text(20),
          age: z.int().min(18).max(99),
          city: text(),
          verified: z.literal(true),
        }),
      )
      .min(3)
      .max(5)
      .optional(),
    offer_teaser: z.uuid().optional(),
    drift: z.boolean().default(false),
  })
  .refine((v) => (v.visual_mode === 'member_cards') === (v.member_cards !== undefined), {
    message: 'member_cards is set exactly when visual_mode is member_cards',
    path: ['member_cards'],
  });

// [WEB W09] proof_trio: three items in the order real, intentional, time.
const PROOF_KEYS = ['real', 'intentional', 'time'] as const;
const ProofTrio = z
  .strictObject({
    title: optionalText(40),
    items: z
      .array(
        z.strictObject({
          key: z.enum(PROOF_KEYS),
          icon: text(),
          title: text(24),
          body: longText(120),
          link: LinkTargetSchema.optional(),
        }),
      )
      .length(3),
    proof_stats: z.array(SourcedStat).optional(),
  })
  .refine((v) => v.items.every((item, i) => item.key === PROOF_KEYS[i]), {
    message: 'items are real, intentional, time, in that order',
    path: ['items'],
  });

// [WEB W10] intro_ring_explainer.
const IntroRingExplainer = z.strictObject({
  title: text(40),
  steps: z.array(z.strictObject({ title: text(28), body: longText(120) })).length(3),
  demo_enabled: z.boolean(),
  demo_caption: optionalText(),
});

// [WEB W11], [WEB W21] feature_list.
const FeatureList = z.strictObject({
  variant: z.enum(['safety']),
  title: text(),
  intro: longText(140).optional(),
  items: z.array(z.strictObject({ icon: text(), title: text(28), body: longText(120) })).min(1),
  cta: link().optional(),
});

// [WEB W17] promise_band.
const PromiseBand = z.strictObject({ line: text(), support: text(80), link: link() });

// [WEB W12] plans_teaser (prices are read from `plans`, never typed here).
const PlansTeaser = z.strictObject({
  title: text(40),
  intro: longText(120),
  highlight_plan: z.enum(CMS_PLAN_KEYS).optional(),
  cta: link(),
  show_black_badge_note: z.boolean().default(true),
});

// [WEB §6.3], [WEB W22] plan_cards, plan_compare_table, billing_facts, black_badge_explainer:
// read from `plans`; the editor writes an intro only.
const PlansIntro = z.strictObject({ intro: longText().optional() });

// [WEB W13] stories_teaser.
const StoriesTeaser = z.strictObject({
  title: text(),
  story_refs: z.array(z.uuid()).min(1).max(3),
  cta: link(),
});

// [WEB W14] city_strip (cities are read from `markets`).
const CityStrip = z.strictObject({
  title: text(),
  diaspora_note: optionalText(),
  cta_waitlist: z.strictObject({ label: text() }),
});

// [WEB W15] press_logos (items are read from `press_items`).
const PressLogos = z.strictObject({ title: text(), min_items: z.int().min(1).default(3) });

// [WEB W16] faq_list: either FAQ refs (3–10, ordered) or a topic filter.
const FaqList = z
  .strictObject({
    title: text(),
    faq_refs: z.array(z.uuid()).min(3).max(10).optional(),
    topic: z.enum(CMS_FAQ_TOPICS).optional(),
    show_more_link: LinkTargetSchema.optional(),
  })
  .refine((v) => (v.faq_refs === undefined) !== (v.topic === undefined), {
    message: 'Either faq_refs or topic',
    path: ['faq_refs'],
  });

// [WEB W18] cta_band.
const CtaBand = z.strictObject({
  title: text(40),
  body: longText(100),
  device_mockup: MediaRef,
  offer_ref: z.uuid().optional(),
});

// [WEB W23] download_panel.
const DownloadPanel = z.strictObject({
  title: text(),
  body: longText().optional(),
  mockup: MediaRef,
});

// [WEB W19] interest_tiles: exactly six tiles, each with a consented photo.
const InterestTiles = z.strictObject({
  title: text(),
  tiles: z
    .array(z.strictObject({ label: text(24), photo: MediaRef, link: LinkTargetSchema.optional() }))
    .length(6),
});

// [WEB W19] circle_invite.
const CircleInvite = z.strictObject({ title: text(), body: longText(160), cta: link() });

// [WEB §6.3], [WEB W20] page_header.
const PageHeader = z.strictObject({
  title: text(40),
  intro: longText(160).optional(),
  breadcrumb_override: optionalText(30),
});

// [WEB §6.3] rich_text: Markdown (ruling, 15 Dec 2026), rendered with raw HTML disabled.
const RichText = z.strictObject({ body: longText(), width: z.enum(['narrow', 'wide']) });

// [WEB §6.3] media_feature.
const MediaFeature = z.strictObject({
  media: MediaRef,
  title: text(),
  body: longText(),
  layout: z.enum(['left', 'right']),
});

// [WEB W20] steps_timeline.
const StepsTimeline = z.strictObject({
  items: z
    .array(
      z.strictObject({
        number: z.int().min(1),
        title: text(28),
        body: longText(200),
        illustration: MediaRef.optional(),
        plan_note: optionalText(),
      }),
    )
    .min(1),
});

// [WEB W26] timeline: real, dated milestones.
const Timeline = z.strictObject({
  items: z.array(z.strictObject({ date: z.iso.date(), title: text(), body: longText() })).min(1),
});

// [WEB W20] glossary.
const Glossary = z.strictObject({
  terms: z.array(z.strictObject({ term: text(), definition: longText() })).min(1),
});

// [WEB W26] values_list (ruling, 15 Dec 2026: a title and a body).
const ValuesList = z.strictObject({
  items: z.array(z.strictObject({ title: text(), body: longText() })).min(1),
});

// [WEB W26] team_grid: a photo only with a consent reference (checked at publish).
const TeamGrid = z.strictObject({
  people: z
    .array(
      z.strictObject({
        name: text(),
        role: text(),
        photo: MediaRef.optional(),
        link: LinkTargetSchema.optional(),
      }),
    )
    .min(1),
});

// [WEB §6.3], [WEB W21] emergency_numbers: numbers are read from `countries` (TRX-022; the
// setting of the same name holds only the website's text since P-1429); the block names the
// countries to show, none meaning every country (ruling, 15 Dec 2026).
const EmergencyNumbers = z.strictObject({
  countries: z.array(z.string().regex(/^[A-Z]{2}$/)).optional(),
});

// [WEB §6.3], [WEB W21] tips_list.
const TipsList = z.strictObject({ title: text(), items: z.array(longText()).min(1) });

// [WEB §6.3] cta_pair.
const CtaPair = z.strictObject({ primary: link(), secondary: link() });

// [WEB §6.3] help_links: a help category, or help articles.
const HelpLinks = z
  .strictObject({
    category_key: optionalText(),
    article_refs: z.array(z.uuid()).min(1).optional(),
  })
  .refine((v) => (v.category_key === undefined) !== (v.article_refs === undefined), {
    message: 'Either category_key or article_refs',
    path: ['category_key'],
  });

// [WEB §6.3], [WEB W24] offer_claim: not at launch (`offers.enabled = false`, OD-01); the
// publish validator refuses it while offers are off.
const OfferClaim = z.strictObject({ offer_id: z.uuid() });

// [WEB §6.3], [WEB W25] waitlist_form: a `cities` id [SQL].
const WaitlistForm = z.strictObject({ default_market: z.int().min(1).optional() });

// [WEB W36] newsletter_signup.
const NewsletterSignup = z
  .strictObject({
    title: text(),
    body: longText().optional(),
    topics: z
      .array(
        z.strictObject({
          key: z.enum(CMS_NEWSLETTER_TOPICS),
          label: text(),
          description: longText().optional(),
        }),
      )
      .min(1),
    default_topics: z.array(z.enum(CMS_NEWSLETTER_TOPICS)).default([]),
  })
  .refine((v) => v.default_topics.every((key) => v.topics.some((topic) => topic.key === key)), {
    message: 'Every default topic is one of the topics',
    path: ['default_topics'],
  });

// [WEB §6.3] form_embed.
const FormEmbed = z.strictObject({ form_key: z.enum(CMS_FORM_KEYS) });

// [WEB §6.3], [WEB W30] job_list.
const JobList = z.strictObject({ filters_enabled: z.boolean() });

// [WEB §6.3], [WEB W29] media_kit: files from the media library, each with its licence.
const MediaKit = z.strictObject({ assets: z.array(MediaRef).min(1) });

// [WEB §6.3], [WEB W35] legal_document_view: a `legal_documents` row [SQL].
const LegalDocumentView = z.strictObject({ document_id: z.uuid() });

/** The kinds an editor may write, with their content schema. */
export const CMS_BLOCK_SCHEMAS = {
  hero_promise: HeroPromise,
  proof_trio: ProofTrio,
  intro_ring_explainer: IntroRingExplainer,
  feature_list: FeatureList,
  promise_band: PromiseBand,
  plans_teaser: PlansTeaser,
  plan_cards: PlansIntro,
  plan_compare_table: PlansIntro,
  billing_facts: PlansIntro,
  black_badge_explainer: PlansIntro,
  stories_teaser: StoriesTeaser,
  city_strip: CityStrip,
  press_logos: PressLogos,
  faq_list: FaqList,
  cta_band: CtaBand,
  download_panel: DownloadPanel,
  interest_tiles: InterestTiles,
  circle_invite: CircleInvite,
  page_header: PageHeader,
  rich_text: RichText,
  media_feature: MediaFeature,
  steps_timeline: StepsTimeline,
  timeline: Timeline,
  glossary: Glossary,
  values_list: ValuesList,
  team_grid: TeamGrid,
  emergency_numbers: EmergencyNumbers,
  tips_list: TipsList,
  cta_pair: CtaPair,
  help_links: HelpLinks,
  offer_claim: OfferClaim,
  waitlist_form: WaitlistForm,
  newsletter_signup: NewsletterSignup,
  form_embed: FormEmbed,
  job_list: JobList,
  media_kit: MediaKit,
  legal_document_view: LegalDocumentView,
} as const;

export type CmsBlockKind = keyof typeof CMS_BLOCK_SCHEMAS;
export const CMS_WRITABLE_BLOCK_KINDS = Object.keys(CMS_BLOCK_SCHEMAS) as CmsBlockKind[];

/**
 * Catalogue kinds whose fields [WEB §6.3] and their module leave undefined (GAP-MOD15-20): refused
 * on write until sourced.
 */
export const CMS_UNDEFINED_BLOCK_KINDS = [
  'investor_updates_list',
  'facts_box',
  'documents_on_request',
  'disclaimer',
  'family_strip',
] as const;

/** The v3.1 kinds the CHECK keeps for old rows [SQL]: read-only, refused on write. */
export const CMS_LEGACY_BLOCK_KINDS = [
  'hero',
  'proof_strip',
  'how_it_works',
  'interests',
  'plans',
  'stories',
  'circle',
  'get_the_app',
  'faq',
  'cta',
  'image',
  'footer',
] as const;

/** Why a block cannot be written. */
export type CmsBlockRefusal = 'unknown_kind' | 'kind_not_defined' | 'kind_read_only' | 'invalid';

export type CmsBlockCheck =
  | { ok: true; content: unknown }
  | { ok: false; reason: CmsBlockRefusal; issues?: z.core.$ZodIssue[] };

/** Validates a block's content for a write; answers the parsed content or why it is refused. */
export const checkBlockContent = (kind: string, content: unknown): CmsBlockCheck => {
  if ((CMS_UNDEFINED_BLOCK_KINDS as readonly string[]).includes(kind)) {
    return { ok: false, reason: 'kind_not_defined' };
  }
  if ((CMS_LEGACY_BLOCK_KINDS as readonly string[]).includes(kind)) {
    return { ok: false, reason: 'kind_read_only' };
  }
  if (!Object.hasOwn(CMS_BLOCK_SCHEMAS, kind)) return { ok: false, reason: 'unknown_kind' };
  const parsed = CMS_BLOCK_SCHEMAS[kind as CmsBlockKind].safeParse(content);
  return parsed.success
    ? { ok: true, content: parsed.data }
    : { ok: false, reason: 'invalid', issues: parsed.error.issues };
};

/** The block schemas as JSON Schema (draft 2020-12), for the admin form generator and the build. */
export const cmsBlockJsonSchemas = (): Record<CmsBlockKind, unknown> =>
  Object.fromEntries(
    CMS_WRITABLE_BLOCK_KINDS.map((kind) => [
      kind,
      z.toJSONSchema(CMS_BLOCK_SCHEMAS[kind], { io: 'input', unrepresentable: 'any' }),
    ]),
  ) as Record<CmsBlockKind, unknown>;
