import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  customType,
  date,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { contentStatus, legalDocKind } from './identity';
import type { AppLocale } from './notifications';
import { appLocale, bytea, citext, isoCountry, sha256Hash, TIMESTAMPTZ } from './types';

// CMS and public website (MOD-15-DB-01, P-0553; MOD-15 plan §3.1): the pages, sections, blocks,
// media, redirects, revisions, publish runs, FAQs, stories, careers, investor, press, journal,
// waitlist and redirect-count tables of migration 0001, with 0152's columns (TRX-088). Constraints,
// indexes, foreign keys, triggers and functions are owned by the SQL migrations; models carry only
// what queries need: names, types, nullability, defaults. Value lists mirror the CHECKs of 0001.
//
// No table here has a row-level policy. They are written by the admin API and the worker; 0001
// still grants the member API login (`app_api`) every table but `waitlist_entries`, which P-0556
// revokes (GAP-MOD15-18). The website reads published content through TRX-021's export.
// Personal data: `waitlist_entries` (sealed identifier and its hash), `job_applications`,
// `story_consents`, `investor_document_grants` (recipient hash); `media_library` rows of real
// people carry a consent reference.

const uuidV7 = sql`uuid_v7()`;

/** The `e164` domain [SQL] over text: a phone number in E.164 form. */
const e164 = customType<{ data: string }>({ dataType: () => 'e164' });

/** `point` [SQL]: `media_library.focal_point`, both coordinates in 0..1 (CHECK). */
const point = customType<{ data: string }>({ dataType: () => 'point' });

/** `site_pages.default_store_behaviour` CHECK [SQL]. */
export const SITE_PAGES_DEFAULT_STORE_BEHAVIOUR = ['auto', 'app_store', 'google_play'] as const;
export type SitePagesDefaultStoreBehaviour = (typeof SITE_PAGES_DEFAULT_STORE_BEHAVIOUR)[number];

/** `site_pages.nav_visibility` CHECK [SQL]. */
export const SITE_PAGES_NAV_VISIBILITY = ['header', 'footer', 'both', 'hidden'] as const;
export type SitePagesNavVisibility = (typeof SITE_PAGES_NAV_VISIBILITY)[number];

/** `site_pages.page_type` CHECK [SQL]. */
export const SITE_PAGES_PAGE_TYPE = [
  'home',
  'standard',
  'landing',
  'legal_wrapper',
  'listing',
] as const;
export type SitePagesPageType = (typeof SITE_PAGES_PAGE_TYPE)[number];

/** `site_pages.template` CHECK [SQL]. */
export const SITE_PAGES_TEMPLATE = [
  'landing',
  'generic',
  'legal',
  'safety',
  'careers',
  'investors',
  'press',
  'help',
  'contact',
  'how_it_works',
  'plans',
  'download',
  'offer',
  'waitlist',
  'about',
  'stories',
  'journal',
  'newsletter',
  'status',
  'campaign',
  'error',
] as const;
export type SitePagesTemplate = (typeof SITE_PAGES_TEMPLATE)[number];

export const sitePages = pgTable('site_pages', {
  id: uuid().primaryKey().default(uuidV7),
  slug: text().notNull(),
  locale: appLocale().$type<AppLocale>().notNull(),
  pageType: text('page_type').$type<SitePagesPageType>().notNull().default('standard'),
  template: text().$type<SitePagesTemplate>().notNull(),
  parentId: uuid('parent_id'),
  navVisibility: text('nav_visibility').$type<SitePagesNavVisibility>().notNull().default('hidden'),
  title: text().notNull(),
  seoTitle: text('seo_title'),
  seoDescription: text('seo_description'),
  ogImageId: uuid('og_image_id'),
  canonicalOverride: text('canonical_override'),
  noindex: boolean().notNull().default(false),
  breadcrumbLabel: text('breadcrumb_label'),
  legalKind: legalDocKind('legal_kind'),
  status: contentStatus().notNull().default('draft'),
  version: integer().notNull().default(1),
  publishedAt: timestamp('published_at', TIMESTAMPTZ),
  updatedBy: uuid('updated_by'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  campaignCode: text('campaign_code'),
  refCode: text('ref_code'),
  defaultStoreBehaviour: text('default_store_behaviour')
    .$type<SitePagesDefaultStoreBehaviour>()
    .notNull()
    .default('auto'),
  expiresAt: timestamp('expires_at', TIMESTAMPTZ),
  submittedAt: timestamp('submitted_at', TIMESTAMPTZ),
  approvedBy: uuid('approved_by'),
  approvedAt: timestamp('approved_at', TIMESTAMPTZ),
  publishedBy: uuid('published_by'),
  publishAt: timestamp('publish_at', TIMESTAMPTZ),
  unpublishAt: timestamp('unpublish_at', TIMESTAMPTZ),
  archivedAt: timestamp('archived_at', TIMESTAMPTZ),
  reviewComment: text('review_comment'),
  liveRevisionId: uuid('live_revision_id'),
  liveVersion: text('live_version'),
  translationGroupId: uuid('translation_group_id'),
  nativeReviewedBy: uuid('native_reviewed_by'),
  nativeReviewedAt: timestamp('native_reviewed_at', TIMESTAMPTZ),
  fallbackToEn: boolean('fallback_to_en').notNull().default(false),
});

/** `site_page_sections.surface` CHECK [SQL]. */
export const SITE_PAGE_SECTIONS_SURFACE = ['bg', 'surface', 'ink_band'] as const;
export type SitePageSectionsSurface = (typeof SITE_PAGE_SECTIONS_SURFACE)[number];

export const sitePageSections = pgTable('site_page_sections', {
  id: uuid().primaryKey().default(uuidV7),
  pageId: uuid('page_id').notNull(),
  position: smallint().notNull(),
  blockId: uuid('block_id'),
  inlineContent: jsonb('inline_content'),
  isVisible: boolean('is_visible').notNull().default(true),
  surface: text().$type<SitePageSectionsSurface>().notNull().default('bg'),
  anchorId: text('anchor_id'),
  visibleLocales: appLocale('visible_locales').$type<AppLocale>().array(),
  visibleFrom: timestamp('visible_from', TIMESTAMPTZ),
  visibleUntil: timestamp('visible_until', TIMESTAMPTZ),
});

/** `site_blocks.kind` CHECK [SQL]. */
export const SITE_BLOCKS_KIND = [
  'hero_promise',
  'proof_trio',
  'intro_ring_explainer',
  'feature_list',
  'promise_band',
  'plans_teaser',
  'plan_cards',
  'plan_compare_table',
  'billing_facts',
  'black_badge_explainer',
  'stories_teaser',
  'city_strip',
  'press_logos',
  'faq_list',
  'cta_band',
  'download_panel',
  'interest_tiles',
  'circle_invite',
  'page_header',
  'rich_text',
  'media_feature',
  'steps_timeline',
  'timeline',
  'glossary',
  'values_list',
  'team_grid',
  'emergency_numbers',
  'tips_list',
  'cta_pair',
  'help_links',
  'offer_claim',
  'waitlist_form',
  'newsletter_signup',
  'form_embed',
  'job_list',
  'investor_updates_list',
  'facts_box',
  'documents_on_request',
  'disclaimer',
  'media_kit',
  'legal_document_view',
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
  'family_strip',
] as const;
export type SiteBlocksKind = (typeof SITE_BLOCKS_KIND)[number];

export const siteBlocks = pgTable('site_blocks', {
  id: uuid().primaryKey().default(uuidV7),
  key: text().notNull(),
  locale: appLocale().$type<AppLocale>().notNull(),
  name: text(),
  reusable: boolean().notNull().default(true),
  kind: text().$type<SiteBlocksKind>().notNull(),
  content: jsonb().notNull(),
  status: contentStatus().notNull().default('draft'),
  updatedBy: uuid('updated_by'),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  submittedAt: timestamp('submitted_at', TIMESTAMPTZ),
  approvedBy: uuid('approved_by'),
  approvedAt: timestamp('approved_at', TIMESTAMPTZ),
  publishedBy: uuid('published_by'),
  publishedAt: timestamp('published_at', TIMESTAMPTZ),
  publishAt: timestamp('publish_at', TIMESTAMPTZ),
  unpublishAt: timestamp('unpublish_at', TIMESTAMPTZ),
  archivedAt: timestamp('archived_at', TIMESTAMPTZ),
  reviewComment: text('review_comment'),
  version: integer().notNull().default(1),
  liveRevisionId: uuid('live_revision_id'),
  liveVersion: text('live_version'),
  translationGroupId: uuid('translation_group_id'),
  nativeReviewedBy: uuid('native_reviewed_by'),
  nativeReviewedAt: timestamp('native_reviewed_at', TIMESTAMPTZ),
  fallbackToEn: boolean('fallback_to_en').notNull().default(false),
});

/** `media_library.kind` CHECK [SQL]. */
export const MEDIA_LIBRARY_KIND = [
  'image',
  'illustration',
  'svg',
  'video',
  'document',
  'font',
  'zip',
] as const;
export type MediaLibraryKind = (typeof MEDIA_LIBRARY_KIND)[number];

/** `media_library.licence` CHECK [SQL]. */
export const MEDIA_LIBRARY_LICENCE = [
  'CC0',
  'CC-BY',
  'commercial',
  'owned',
  'model_release',
] as const;
export type MediaLibraryLicence = (typeof MEDIA_LIBRARY_LICENCE)[number];

/** `media_library.status` CHECK (0237, P-0769): only `ready` media publishes. */
export const MEDIA_LIBRARY_STATUS = ['uploading', 'ready', 'rejected'] as const;
export type MediaLibraryStatus = (typeof MEDIA_LIBRARY_STATUS)[number];

export const mediaLibrary = pgTable('media_library', {
  id: uuid().primaryKey().default(uuidV7),
  storageKey: text('storage_key').notNull(),
  kind: text().$type<MediaLibraryKind>().notNull(),
  mimeType: text('mime_type').notNull(),
  bytes: integer().notNull(),
  width: smallint(),
  height: smallint(),
  altTextKey: text('alt_text_key'),
  decorative: boolean().notNull().default(false),
  captionKey: text('caption_key'),
  credit: text(),
  sourceUrl: text('source_url'),
  licence: text().$type<MediaLibraryLicence>().notNull(),
  licenceUrl: text('licence_url'),
  licenceRef: text('licence_ref'),
  consentRef: text('consent_ref'),
  modelReleaseRef: text('model_release_ref'),
  isRealMemberOrModel: boolean('is_real_member_or_model').notNull().default(false),
  focalPoint: point('focal_point'),
  darkVariantId: uuid('dark_variant_id'),
  renditions: jsonb().notNull().default([]),
  internalOnly: boolean('internal_only').notNull().default(false),
  expiresAt: timestamp('expires_at', TIMESTAMPTZ),
  uploadedBy: uuid('uploaded_by'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  archivedAt: timestamp('archived_at', TIMESTAMPTZ),
  // 0237 (P-0769): the upload's state, the declared digest, and the edit tag.
  status: text().$type<MediaLibraryStatus>().notNull().default('uploading'),
  version: integer().notNull().default(1),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  sha256: text(),
  // 0255 (P-0857): cms.media.process's bookkeeping (renditions made, attempts, last error code).
  processedAt: timestamp('processed_at', TIMESTAMPTZ),
  processingAttempts: smallint('processing_attempts').notNull().default(0),
  lastError: text('last_error'),
  nextAttemptAt: timestamp('next_attempt_at', TIMESTAMPTZ),
  // 0344 (P-1187): a story share photo promoted into the library: its upload and its story.
  sourceUploadId: uuid('source_upload_id'),
  sourceStoryId: uuid('source_story_id'),
});

/** `redirects.source` CHECK [SQL]. */
export const REDIRECTS_SOURCE = ['manual', 'slug_change', 'import'] as const;
export type RedirectsSource = (typeof REDIRECTS_SOURCE)[number];

export const redirects = pgTable('redirects', {
  id: uuid().primaryKey().default(uuidV7),
  fromPath: text('from_path').notNull(),
  toTarget: text('to_target'),
  code: smallint().notNull().default(301),
  locale: appLocale().$type<AppLocale>(),
  source: text().$type<RedirectsSource>().notNull().default('manual'),
  expiresAt: timestamp('expires_at', TIMESTAMPTZ),
  hits: bigint({ mode: 'number' }).notNull().default(0),
  lastHitAt: timestamp('last_hit_at', TIMESTAMPTZ),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/** `content_revisions.entity_type` CHECK [SQL]. */
export const CONTENT_REVISIONS_ENTITY_TYPE = [
  'site_pages',
  'site_blocks',
  'stories',
  'careers_jobs',
  'investor_documents',
  'press_items',
  'help_articles',
  'legal_documents',
  'faqs',
  'journal_articles',
  'site_settings',
  'offer_campaigns',
] as const;
export type ContentRevisionsEntityType = (typeof CONTENT_REVISIONS_ENTITY_TYPE)[number];

/** `content_revisions.kind` CHECK [SQL]. */
export const CONTENT_REVISIONS_KIND = [
  'save',
  'submit',
  'approve',
  'publish',
  'unpublish',
  'restore',
] as const;
export type ContentRevisionsKind = (typeof CONTENT_REVISIONS_KIND)[number];

export const contentRevisions = pgTable('content_revisions', {
  id: uuid().primaryKey().default(uuidV7),
  entityType: text('entity_type').$type<ContentRevisionsEntityType>().notNull(),
  entityId: text('entity_id').notNull(),
  version: integer().notNull(),
  kind: text().$type<ContentRevisionsKind>().notNull().default('save'),
  status: contentStatus(),
  data: jsonb().notNull(),
  comment: text(),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/** `cms_publish_runs.status` CHECK [SQL]; `queued` from migration 0250 (P-0853, TRX-627). */
export const CMS_PUBLISH_RUNS_STATUS = [
  'queued',
  'running',
  'succeeded',
  'failed',
  'rolled_back',
] as const;
export type CmsPublishRunsStatus = (typeof CMS_PUBLISH_RUNS_STATUS)[number];

/** `cms_publish_runs.trigger` CHECK (migration 0250, P-0853, TRX-627): what queued a run. */
export const CMS_PUBLISH_RUNS_TRIGGER = [
  'publish',
  'unpublish',
  'schedule',
  'rebuild',
  'settings',
] as const;
export type CmsPublishRunsTrigger = (typeof CMS_PUBLISH_RUNS_TRIGGER)[number];

export const cmsPublishRuns = pgTable('cms_publish_runs', {
  id: uuid().primaryKey().default(uuidV7),
  entityType: text('entity_type').notNull(),
  entityId: text('entity_id').notNull(),
  version: integer().notNull(),
  status: text().$type<CmsPublishRunsStatus>().notNull().default('running'),
  steps: jsonb().notNull().default([]),
  error: text(),
  startedBy: uuid('started_by'),
  startedAt: timestamp('started_at', TIMESTAMPTZ).notNull().defaultNow(),
  finishedAt: timestamp('finished_at', TIMESTAMPTZ),
  queuedAt: timestamp('queued_at', TIMESTAMPTZ).notNull().defaultNow(),
  trigger: text().$type<CmsPublishRunsTrigger>().notNull().default('publish'),
  /** Migration 0331 (P-1128, TRX-902): the build, its Pages deployment, the rollback target. */
  buildRef: text('build_ref'),
  deploymentId: text('deployment_id'),
  rolledBackTo: text('rolled_back_to'),
});

/** `faqs.topics` CHECK [SQL]. */
export const FAQS_TOPICS = [
  'home',
  'plans',
  'safety',
  'download',
  'offer',
  'how_it_works',
] as const;
export type FaqsTopics = (typeof FAQS_TOPICS)[number];

export const faqs = pgTable('faqs', {
  id: uuid().primaryKey().default(uuidV7),
  question: text().notNull(),
  answerMd: text('answer_md').notNull(),
  locale: appLocale().$type<AppLocale>().notNull().default('en'),
  topics: text().$type<FaqsTopics>().array().notNull().default([]),
  sort: smallint().notNull().default(0),
  sourceRule: text('source_rule'),
  status: contentStatus().notNull().default('draft'),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  updatedBy: uuid('updated_by'),
  submittedAt: timestamp('submitted_at', TIMESTAMPTZ),
  approvedBy: uuid('approved_by'),
  approvedAt: timestamp('approved_at', TIMESTAMPTZ),
  publishedBy: uuid('published_by'),
  publishedAt: timestamp('published_at', TIMESTAMPTZ),
  publishAt: timestamp('publish_at', TIMESTAMPTZ),
  unpublishAt: timestamp('unpublish_at', TIMESTAMPTZ),
  archivedAt: timestamp('archived_at', TIMESTAMPTZ),
  reviewComment: text('review_comment'),
  version: integer().notNull().default(1),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  liveRevisionId: uuid('live_revision_id'),
  liveVersion: text('live_version'),
  translationGroupId: uuid('translation_group_id'),
  nativeReviewedBy: uuid('native_reviewed_by'),
  nativeReviewedAt: timestamp('native_reviewed_at', TIMESTAMPTZ),
  fallbackToEn: boolean('fallback_to_en').notNull().default(false),
});

/** `stories.consent_status` CHECK [SQL]. */
export const STORIES_CONSENT_STATUS = ['active', 'withdrawn'] as const;
export type StoriesConsentStatus = (typeof STORIES_CONSENT_STATUS)[number];

export const stories = pgTable('stories', {
  id: uuid().primaryKey().default(uuidV7),
  slug: text().notNull(),
  locale: appLocale().$type<AppLocale>().notNull().default('en'),
  title: text().notNull(),
  bodyMd: text('body_md').notNull(),
  imageId: uuid('image_id'),
  coupleDisplayNames: text('couple_display_names'),
  city: text(),
  metYear: smallint('met_year'),
  pullQuote: text('pull_quote'),
  photoIds: uuid('photo_ids')
    .array()
    .notNull()
    .default(sql`'{}'::uuid[]`),
  consentRef: text('consent_ref'),
  bothConsentedAt: timestamp('both_consented_at', TIMESTAMPTZ),
  consentStatus: text('consent_status').$type<StoriesConsentStatus>().notNull().default('active'),
  consentedLocales: appLocale('consented_locales')
    .$type<AppLocale>()
    .array()
    .notNull()
    .default(['en']),
  approvedTextVersion: integer('approved_text_version'),
  tags: text().array().notNull().default([]),
  withdrawnAt: timestamp('withdrawn_at', TIMESTAMPTZ),
  status: contentStatus().notNull().default('draft'),
  publishedAt: timestamp('published_at', TIMESTAMPTZ),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  consentScopes: text('consent_scopes').array().notNull().default(['text']),
  updatedBy: uuid('updated_by'),
  submittedAt: timestamp('submitted_at', TIMESTAMPTZ),
  approvedBy: uuid('approved_by'),
  approvedAt: timestamp('approved_at', TIMESTAMPTZ),
  publishedBy: uuid('published_by'),
  publishAt: timestamp('publish_at', TIMESTAMPTZ),
  unpublishAt: timestamp('unpublish_at', TIMESTAMPTZ),
  archivedAt: timestamp('archived_at', TIMESTAMPTZ),
  reviewComment: text('review_comment'),
  version: integer().notNull().default(1),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  liveRevisionId: uuid('live_revision_id'),
  liveVersion: text('live_version'),
  translationGroupId: uuid('translation_group_id'),
  nativeReviewedBy: uuid('native_reviewed_by'),
  nativeReviewedAt: timestamp('native_reviewed_at', TIMESTAMPTZ),
  fallbackToEn: boolean('fallback_to_en').notNull().default(false),
  seo: jsonb().notNull().default({}),
});

export const storyConsents = pgTable('story_consents', {
  id: uuid().primaryKey().default(uuidV7),
  submissionId: uuid('submission_id'),
  storyId: uuid('story_id'),
  partnerNo: smallint('partner_no').notNull(),
  userId: uuid('user_id'),
  firstName: text('first_name').notNull(),
  emailEnc: bytea('email_enc'),
  emailHash: sha256Hash('email_hash').notNull(),
  confirmTokenHash: sha256Hash('confirm_token_hash'),
  confirmedAt: timestamp('confirmed_at', TIMESTAMPTZ),
  textApprovedVersion: integer('text_approved_version'),
  withdrawnAt: timestamp('withdrawn_at', TIMESTAMPTZ),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/** `careers_jobs.apply_method` CHECK [SQL]. */
export const CAREERS_JOBS_APPLY_METHOD = ['internal_form', 'external_url'] as const;
export type CareersJobsApplyMethod = (typeof CAREERS_JOBS_APPLY_METHOD)[number];

/** `careers_jobs.employment_type` CHECK [SQL]. */
export const CAREERS_JOBS_EMPLOYMENT_TYPE = [
  'full_time',
  'part_time',
  'contract',
  'internship',
] as const;
export type CareersJobsEmploymentType = (typeof CAREERS_JOBS_EMPLOYMENT_TYPE)[number];

/** `careers_jobs.remote_policy` CHECK [SQL]. */
export const CAREERS_JOBS_REMOTE_POLICY = ['onsite', 'hybrid', 'remote'] as const;
export type CareersJobsRemotePolicy = (typeof CAREERS_JOBS_REMOTE_POLICY)[number];

/** `careers_jobs.salary_period` CHECK [SQL]. */
export const CAREERS_JOBS_SALARY_PERIOD = ['year', 'month', 'hour'] as const;
export type CareersJobsSalaryPeriod = (typeof CAREERS_JOBS_SALARY_PERIOD)[number];

export const careersJobs = pgTable('careers_jobs', {
  id: uuid().primaryKey().default(uuidV7),
  slug: text().notNull(),
  title: text().notNull(),
  team: text().notNull(),
  location: text().notNull(),
  employmentType: text('employment_type').$type<CareersJobsEmploymentType>().notNull(),
  remotePolicy: text('remote_policy').$type<CareersJobsRemotePolicy>(),
  descriptionMd: text('description_md').notNull(),
  summary: text(),
  responsibilities: jsonb(),
  requirements: jsonb(),
  niceToHave: jsonb('nice_to_have'),
  benefits: jsonb(),
  hiringProcess: jsonb('hiring_process'),
  salaryMin: integer('salary_min'),
  salaryMax: integer('salary_max'),
  salaryCurrency: text('salary_currency'),
  salaryPeriod: text('salary_period').$type<CareersJobsSalaryPeriod>(),
  city: text(),
  country: isoCountry(),
  applicantCountries: isoCountry('applicant_countries')
    .array()
    .notNull()
    .default(sql`'{}'::iso_country[]`),
  applyMethod: text('apply_method')
    .$type<CareersJobsApplyMethod>()
    .notNull()
    .default('internal_form'),
  externalUrl: text('external_url'),
  hiringManagerEmail: citext('hiring_manager_email'),
  applyEmail: citext('apply_email'),
  status: contentStatus().notNull().default('draft'),
  publishedAt: timestamp('published_at', TIMESTAMPTZ),
  closesAt: timestamp('closes_at', TIMESTAMPTZ),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  updatedBy: uuid('updated_by'),
  submittedAt: timestamp('submitted_at', TIMESTAMPTZ),
  approvedBy: uuid('approved_by'),
  approvedAt: timestamp('approved_at', TIMESTAMPTZ),
  publishedBy: uuid('published_by'),
  publishAt: timestamp('publish_at', TIMESTAMPTZ),
  unpublishAt: timestamp('unpublish_at', TIMESTAMPTZ),
  archivedAt: timestamp('archived_at', TIMESTAMPTZ),
  reviewComment: text('review_comment'),
  version: integer().notNull().default(1),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  liveRevisionId: uuid('live_revision_id'),
  liveVersion: text('live_version'),
  seo: jsonb().notNull().default({}),
});

/** `job_applications.right_to_work` CHECK [SQL]. */
export const JOB_APPLICATIONS_RIGHT_TO_WORK = ['yes', 'no', 'needs_sponsorship'] as const;
export type JobApplicationsRightToWork = (typeof JOB_APPLICATIONS_RIGHT_TO_WORK)[number];

/** `job_applications.status` CHECK [SQL]. */
export const JOB_APPLICATIONS_STATUS = [
  'received',
  'reviewing',
  'interview',
  'offer',
  'hired',
  'not_progressed',
  'withdrawn',
] as const;
export type JobApplicationsStatus = (typeof JOB_APPLICATIONS_STATUS)[number];

export const jobApplications = pgTable('job_applications', {
  id: uuid().primaryKey().default(uuidV7),
  jobId: uuid('job_id').notNull(),
  fullName: text('full_name').notNull(),
  email: citext().notNull(),
  phone: e164(),
  links: text().array().notNull().default([]),
  cvUploadId: uuid('cv_upload_id'),
  coverNote: text('cover_note'),
  currentLocation: text('current_location'),
  rightToWork: text('right_to_work').$type<JobApplicationsRightToWork>(),
  heardFrom: text('heard_from'),
  consentFutureRoles: boolean('consent_future_roles').notNull().default(false),
  retentionUntil: timestamp('retention_until', TIMESTAMPTZ),
  internalNotes: text('internal_notes'),
  consentAt: timestamp('consent_at', TIMESTAMPTZ).notNull(),
  status: text().$type<JobApplicationsStatus>().notNull().default('received'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  reference: text().default(sql`('J-'::text || nextval('job_application_ref_seq'::regclass))`),
  locale: appLocale().$type<AppLocale>().notNull().default('en'),
});

/** `investor_documents.kind` CHECK [SQL]. */
export const INVESTOR_DOCUMENTS_KIND = [
  'update',
  'deck',
  'report',
  'faq',
  'financials',
  'cap_table',
  'dd_pack',
] as const;
export type InvestorDocumentsKind = (typeof INVESTOR_DOCUMENTS_KIND)[number];

/** `investor_documents.visibility` CHECK [SQL]. */
export const INVESTOR_DOCUMENTS_VISIBILITY = ['public', 'gated'] as const;
export type InvestorDocumentsVisibility = (typeof INVESTOR_DOCUMENTS_VISIBILITY)[number];

export const investorDocuments = pgTable('investor_documents', {
  id: uuid().primaryKey().default(uuidV7),
  title: text().notNull(),
  kind: text().$type<InvestorDocumentsKind>().notNull(),
  visibility: text().$type<InvestorDocumentsVisibility>().notNull().default('gated'),
  summary: text(),
  docDate: date('doc_date'),
  bodyMd: text('body_md'),
  fileId: uuid('file_id'),
  attachmentIds: uuid('attachment_ids')
    .array()
    .notNull()
    .default(sql`'{}'::uuid[]`),
  financeSignoffBy: uuid('finance_signoff_by'),
  status: contentStatus().notNull().default('draft'),
  publishedAt: timestamp('published_at', TIMESTAMPTZ),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  legalReviewRef: text('legal_review_ref'),
  updatedBy: uuid('updated_by'),
  submittedAt: timestamp('submitted_at', TIMESTAMPTZ),
  approvedBy: uuid('approved_by'),
  approvedAt: timestamp('approved_at', TIMESTAMPTZ),
  publishedBy: uuid('published_by'),
  publishAt: timestamp('publish_at', TIMESTAMPTZ),
  unpublishAt: timestamp('unpublish_at', TIMESTAMPTZ),
  archivedAt: timestamp('archived_at', TIMESTAMPTZ),
  reviewComment: text('review_comment'),
  version: integer().notNull().default(1),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  liveRevisionId: uuid('live_revision_id'),
  liveVersion: text('live_version'),
  slug: text(),
  seo: jsonb().notNull().default({}),
});

export const investorDocumentGrants = pgTable('investor_document_grants', {
  id: uuid().primaryKey().default(uuidV7),
  documentId: uuid('document_id').notNull(),
  contactSubmissionId: uuid('contact_submission_id'),
  recipientEmailHash: sha256Hash('recipient_email_hash').notNull(),
  approvedBy: uuid('approved_by').notNull(),
  linkExpiresAt: timestamp('link_expires_at', TIMESTAMPTZ).notNull(),
  openedAt: timestamp('opened_at', TIMESTAMPTZ),
  revokedAt: timestamp('revoked_at', TIMESTAMPTZ),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  // Migration 0291 (P-0871, TRX-646): the link's token hash, its opens and the revocation.
  tokenHash: sha256Hash('token_hash').notNull(),
  openCount: integer('open_count').notNull().default(0),
  lastOpenedAt: timestamp('last_opened_at', TIMESTAMPTZ),
  revokedBy: uuid('revoked_by'),
  revokeReason: text('revoke_reason'),
});

/** `press_items.kind` CHECK [SQL]. */
export const PRESS_ITEMS_KIND = ['release', 'coverage', 'kit'] as const;
export type PressItemsKind = (typeof PRESS_ITEMS_KIND)[number];

export const pressItems = pgTable('press_items', {
  id: uuid().primaryKey().default(uuidV7),
  kind: text().$type<PressItemsKind>().notNull(),
  title: text().notNull(),
  outlet: text(),
  url: text(),
  summary: text(),
  bodyMd: text('body_md'),
  fileId: uuid('file_id'),
  logoId: uuid('logo_id'),
  logoPermission: boolean('logo_permission').notNull().default(false),
  attachmentIds: uuid('attachment_ids')
    .array()
    .notNull()
    .default(sql`'{}'::uuid[]`),
  publishedOn: date('published_on'),
  status: contentStatus().notNull().default('draft'),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  linkCheckedAt: timestamp('link_checked_at', TIMESTAMPTZ),
  linkStatus: smallint('link_status'),
  updatedBy: uuid('updated_by'),
  submittedAt: timestamp('submitted_at', TIMESTAMPTZ),
  approvedBy: uuid('approved_by'),
  approvedAt: timestamp('approved_at', TIMESTAMPTZ),
  publishedBy: uuid('published_by'),
  publishedAt: timestamp('published_at', TIMESTAMPTZ),
  publishAt: timestamp('publish_at', TIMESTAMPTZ),
  unpublishAt: timestamp('unpublish_at', TIMESTAMPTZ),
  archivedAt: timestamp('archived_at', TIMESTAMPTZ),
  reviewComment: text('review_comment'),
  version: integer().notNull().default(1),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  liveRevisionId: uuid('live_revision_id'),
  liveVersion: text('live_version'),
  slug: text(),
  seo: jsonb().notNull().default({}),
});

export const journalArticles = pgTable('journal_articles', {
  id: uuid().primaryKey().default(uuidV7),
  slug: text().notNull(),
  locale: appLocale().$type<AppLocale>().notNull().default('en'),
  title: text().notNull(),
  excerpt: text().notNull(),
  categoryId: smallint('category_id').notNull(),
  tags: text().array().notNull().default([]),
  authorId: uuid('author_id'),
  heroImageId: uuid('hero_image_id'),
  body: jsonb().notNull().default([]),
  readingTimeMin: smallint('reading_time_min'),
  relatedIds: uuid('related_ids')
    .array()
    .notNull()
    .default(sql`'{}'::uuid[]`),
  seo: jsonb().notNull().default({}),
  medicalOrLegalReview: boolean('medical_or_legal_review').notNull().default(false),
  reviewerId: uuid('reviewer_id'),
  status: contentStatus().notNull().default('draft'),
  publishedAt: timestamp('published_at', TIMESTAMPTZ),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  isFeatured: boolean('is_featured').notNull().default(false),
  updatedBy: uuid('updated_by'),
  submittedAt: timestamp('submitted_at', TIMESTAMPTZ),
  approvedBy: uuid('approved_by'),
  approvedAt: timestamp('approved_at', TIMESTAMPTZ),
  publishedBy: uuid('published_by'),
  publishAt: timestamp('publish_at', TIMESTAMPTZ),
  unpublishAt: timestamp('unpublish_at', TIMESTAMPTZ),
  archivedAt: timestamp('archived_at', TIMESTAMPTZ),
  reviewComment: text('review_comment'),
  version: integer().notNull().default(1),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  liveRevisionId: uuid('live_revision_id'),
  liveVersion: text('live_version'),
  translationGroupId: uuid('translation_group_id'),
  nativeReviewedBy: uuid('native_reviewed_by'),
  nativeReviewedAt: timestamp('native_reviewed_at', TIMESTAMPTZ),
  fallbackToEn: boolean('fallback_to_en').notNull().default(false),
});

export const journalCategories = pgTable('journal_categories', {
  id: smallint().generatedAlwaysAsIdentity().primaryKey(),
  slug: text().notNull(),
  nameKey: text('name_key').notNull(),
  sort: smallint().notNull().default(0),
  requiresTsReview: boolean('requires_ts_review').notNull().default(false),
  isActive: boolean('is_active').notNull().default(true),
});

export const journalAuthors = pgTable('journal_authors', {
  id: uuid().primaryKey().default(uuidV7),
  name: text().notNull(),
  roleKey: text('role_key'),
  photoId: uuid('photo_id'),
  consentRef: text('consent_ref'),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  // 0249 (P-0854): stamped by set_updated_at() on each change; the admin API's If-Match tag.
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/** `waitlist_entries.channel` CHECK [SQL]. */
export const WAITLIST_ENTRIES_CHANNEL = ['email', 'sms', 'whatsapp'] as const;
export type WaitlistEntriesChannel = (typeof WAITLIST_ENTRIES_CHANNEL)[number];

/** `waitlist_entries.i_am` CHECK [SQL]. */
export const WAITLIST_ENTRIES_I_AM = ['woman', 'man', 'prefer_not_to_say'] as const;
export type WaitlistEntriesIAm = (typeof WAITLIST_ENTRIES_I_AM)[number];

/** `waitlist_entries.src` CHECK [SQL]. */
export const WAITLIST_ENTRIES_SRC = ['web', 'qr', 'sms', 'email', 'social'] as const;
export type WaitlistEntriesSrc = (typeof WAITLIST_ENTRIES_SRC)[number];

/** `waitlist_entries.status` CHECK [SQL]. */
export const WAITLIST_ENTRIES_STATUS = [
  'pending',
  'confirmed',
  'invited',
  'notified',
  'deleted',
] as const;
export type WaitlistEntriesStatus = (typeof WAITLIST_ENTRIES_STATUS)[number];

export const waitlistEntries = pgTable('waitlist_entries', {
  id: uuid().primaryKey().default(uuidV7),
  channel: text().$type<WaitlistEntriesChannel>().notNull(),
  identifierEnc: bytea('identifier_enc'),
  identifierHash: sha256Hash('identifier_hash').notNull(),
  cityId: integer('city_id'),
  cityText: text('city_text'),
  country: isoCountry().notNull(),
  iAm: text('i_am').$type<WaitlistEntriesIAm>(),
  locale: appLocale().$type<AppLocale>().notNull().default('en'),
  status: text().$type<WaitlistEntriesStatus>().notNull().default('pending'),
  consentedAt: timestamp('consented_at', TIMESTAMPTZ).notNull(),
  marketingOptIn: boolean('marketing_opt_in').notNull().default(false),
  confirmTokenHash: sha256Hash('confirm_token_hash'),
  sourcePage: text('source_page'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  confirmedAt: timestamp('confirmed_at', TIMESTAMPTZ),
  notifiedAt: timestamp('notified_at', TIMESTAMPTZ),
  deletedAt: timestamp('deleted_at', TIMESTAMPTZ),
  invitedAt: timestamp('invited_at', TIMESTAMPTZ),
  otpChallengeId: uuid('otp_challenge_id'),
  campaignCode: text('campaign_code'),
  refCode: text('ref_code'),
  src: text().$type<WaitlistEntriesSrc>(),
  ageConfirmedAt: timestamp('age_confirmed_at', TIMESTAMPTZ).notNull().defaultNow(),
  // P-0620 (migration 0200): which consent text was accepted.
  consentTextHash: sha256Hash('consent_text_hash'),
  consentTextVersion: text('consent_text_version'),
  // P-1178 (migration 0342): when the person left the list.
  unsubscribedAt: timestamp('unsubscribed_at', TIMESTAMPTZ),
});

/**
 * Waitlist e-mail unsubscribe links (migration 0342, P-1178): the SHA-256 of the token only, one
 * entry each, valid until `expires_at`. No app role reads it but the worker (its purge):
 * `issue_waitlist_unsubscribe_token` and `waitlist_unsubscribe` are the only way in.
 */
export const waitlistUnsubscribeTokens = pgTable('waitlist_unsubscribe_tokens', {
  tokenHash: sha256Hash('token_hash').primaryKey(),
  entryId: uuid('entry_id').notNull(),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', TIMESTAMPTZ).notNull(),
});

/** `media_object_deletions.bucket` CHECK (0373, P-1394; 0375, P-1393: the evidence two). */
export const MEDIA_OBJECT_DELETIONS_BUCKET = [
  'quarantine',
  'originals',
  'variants',
  'evidence_quarantine',
  'evidence_originals',
] as const;
export type MediaObjectDeletionBucket = (typeof MEDIA_OBJECT_DELETIONS_BUCKET)[number];

/**
 * `media_object_deletions.source` CHECK (0373): what asked for the delete. 0375 (P-1393) adds the
 * worker's purges, P-1406's included.
 */
export const MEDIA_OBJECT_DELETIONS_SOURCE = [
  'story_photo_unpromote',
  'media_purge',
  'media_upload_abandon',
  'cms_media_purge',
  'age_check_id_purge',
  'applications_purge',
  'contact_retention',
  'stories_withdraw',
  'web_uploads_purge',
] as const;
export type MediaObjectDeletionSource = (typeof MEDIA_OBJECT_DELETIONS_SOURCE)[number];

/**
 * `media_object_deletions` (0373, P-1394, TRX-1169): storage objects to delete after the
 * transaction that dropped their row; a row goes once its object is gone. `retention.purge` retries
 * the rest, counting `attempts`; `ops.checks` alerts at three. Admin API and worker only.
 */
export const mediaObjectDeletions = pgTable('media_object_deletions', {
  id: uuid('id')
    .primaryKey()
    .default(sql`uuid_v7()`),
  bucket: text().$type<MediaObjectDeletionBucket>().notNull(),
  storageKey: text('storage_key').notNull(),
  source: text().$type<MediaObjectDeletionSource>().notNull(),
  requestedAt: timestamp('requested_at', TIMESTAMPTZ).notNull().defaultNow(),
  attempts: integer().notNull().default(0),
  lastAttemptAt: timestamp('last_attempt_at', TIMESTAMPTZ),
});

/** `web_redirects_daily.event` CHECK [SQL]. */
export const WEB_REDIRECTS_DAILY_EVENT = ['store_redirect', 'qr_scan'] as const;
export type WebRedirectsDailyEvent = (typeof WEB_REDIRECTS_DAILY_EVENT)[number];

/** `web_redirects_daily.store` CHECK [SQL]. */
export const WEB_REDIRECTS_DAILY_STORE = [
  'app_store',
  'google_play',
  'download',
  'waitlist',
] as const;
export type WebRedirectsDailyStore = (typeof WEB_REDIRECTS_DAILY_STORE)[number];

export const webRedirectsDaily = pgTable(
  'web_redirects_daily',
  {
    day: date().notNull(),
    event: text().$type<WebRedirectsDailyEvent>().notNull(),
    store: text().$type<WebRedirectsDailyStore>().notNull(),
    src: text().notNull().default(''),
    placement: text().notNull().default(''),
    campaign: text().notNull().default(''),
    country: text().notNull().default(''),
    hits: integer().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.day,
        table.event,
        table.store,
        table.src,
        table.placement,
        table.campaign,
        table.country,
      ],
    }),
  ],
);
