/** PM3 and the profile fields of `PATCH /v1/me/profile` (MOD-04-API-01; [SQL] `profiles`). */

export const BIO_MAX = 300;
export const JOB_TITLE_MAX = 40;
export const EMPLOYER_MAX = 40;
export const HEIGHT_MIN_CM = 120;
export const HEIGHT_MAX_CM = 230;
/** At most 6 spoken languages (trigger `trg_profile_languages_max`, [DDR M49]). */
export const LANGUAGES_MAX = 6;

export const INTENTIONS = [
  'long_term',
  'long_open_short',
  'short_term',
  'friends',
  'figuring_out',
] as const;
export type Intention = (typeof INTENTIONS)[number];

export const RELATIONSHIP_HISTORIES = [
  'never_married',
  'divorced',
  'separated',
  'widowed',
  'prefer_not',
] as const;
export type RelationshipHistory = (typeof RELATIONSHIP_HISTORIES)[number];

/** The fields a member writes through `PATCH /v1/me/profile`; absent means unchanged. */
export interface ProfileChange {
  bio?: string | null;
  intention?: Intention;
  height_cm?: number | null;
  relationship_history?: RelationshipHistory | null;
  job_title?: string | null;
  employer?: string | null;
  show_employer?: boolean;
  industry_id?: number | null;
  /** The whole list, in order; empty means "prefer not to say" ([UF §9.1]). */
  languages?: string[];
}

/** The free-text fields and the abuse-rule surface each is checked against ([SQL] `abuse_rules`). */
export const TEXT_FIELD_SURFACES = {
  bio: 'bio',
  job_title: 'job_title',
  // `abuse_rules.applies_to` has no employer surface; an employer is held to the job-title rules.
  employer: 'job_title',
} as const;
