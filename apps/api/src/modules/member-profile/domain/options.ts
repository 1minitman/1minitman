import type { FieldError } from '@1minitman/contracts';
import { ProblemError } from '../../../platform/errors';

// The option catalogue as answers and preferences check it (MOD-04-API-02, P-0385; MOD-04 plan
// §4.3 rules 4–5; TRX-068). Pure: the store reads the catalogue, these functions decide.

export interface CatalogueOption {
  id: number;
  preferNotToSay: boolean;
}

export interface CatalogueSet {
  key: string;
  labelKey: string;
  questionKey: string | null;
  /** The catalogue's order. */
  sort: number;
  inProfile: boolean;
  /** Asked on P3 as "open to". */
  inPreferences: boolean;
  multiSelect: boolean;
  maxSelect: number | null;
  /** The consent a non-empty answer needs (`faith`, `genotype`); null for none. */
  needsConsent: string | null;
  premiumOnly: boolean;
  canBeDealbreaker: boolean;
  /** Active options by key. */
  options: ReadonlyMap<string, CatalogueOption>;
}

export type Catalogue = ReadonlyMap<string, CatalogueSet>;

/** What the caller needs to know about the member to accept a write. */
export interface Writer {
  /** TRX-068 ("open upgrade flow", TRX-202): a verified member may write premium sections. */
  verified: boolean;
  /** Consent kinds whose latest record is `granted`. */
  consents: ReadonlySet<string>;
}

export interface SetWrite {
  setKey: string;
  optionIds: number[];
}

const fail = (errors: FieldError[]): never => {
  throw new ProblemError('validation', { errors });
};
const field = (path: string, code: FieldError['code'], message: string): FieldError => ({
  path,
  code,
  message,
});

/**
 * The option ids for one set's keys, or the field errors: every key must be an active option of
 * the set, once; "prefer not to say" stands alone and is always accepted (rule 5); a single-select
 * set takes one option, a multi-select one up to `max_select`.
 */
export const optionIdsOf = (
  set: CatalogueSet,
  keys: readonly string[],
  path: string,
): { ids: number[]; errors: FieldError[]; preferNotToSay: boolean } => {
  const errors: FieldError[] = [];
  const ids: number[] = [];
  let preferNotToSay = false;
  const seen = new Set<string>();
  for (const key of keys) {
    const option = set.options.get(key);
    if (!option) {
      errors.push(field(path, 'not_allowed', `${key} is not an option of ${set.key}`));
      continue;
    }
    if (seen.has(key)) {
      errors.push(field(path, 'not_allowed', `${key} is given twice`));
      continue;
    }
    seen.add(key);
    if (option.preferNotToSay) preferNotToSay = true;
    ids.push(option.id);
  }
  if (preferNotToSay && ids.length > 1) {
    errors.push(field(path, 'not_allowed', '"prefer not to say" stands alone'));
  } else if (!set.multiSelect && ids.length > 1) {
    errors.push(field(path, 'out_of_range', `${set.key} takes one option`));
  } else if (set.multiSelect && set.maxSelect !== null && ids.length > set.maxSelect) {
    errors.push(field(path, 'out_of_range', `${set.key} takes at most ${set.maxSelect}`));
  }
  return { ids, errors, preferNotToSay };
};

/**
 * `PUT /v1/me/answers`: the writes for the named sets. Field errors (422) come first; then a
 * sensitive set answered without its consent is 403 `consent_missing` (rule 4), and a
 * premium-only set answered by an unverified member 403 `entitlement` (TRX-068). Clearing a set
 * (an empty list) and "prefer not to say" need neither: nothing sensitive is stored.
 */
export const checkAnswers = (
  input: Readonly<Record<string, readonly string[]>>,
  catalogue: Catalogue,
  writer: Writer,
): SetWrite[] => {
  const errors: FieldError[] = [];
  const writes: (SetWrite & { set: CatalogueSet; substantive: boolean })[] = [];
  for (const [setKey, keys] of Object.entries(input)) {
    const path = `answers.${setKey}`;
    const set = catalogue.get(setKey);
    if (!set || !set.inProfile) {
      errors.push(field(path, 'not_allowed', `${setKey} is not a profile question`));
      continue;
    }
    const checked = optionIdsOf(set, keys, path);
    errors.push(...checked.errors);
    writes.push({
      setKey,
      optionIds: checked.ids,
      set,
      substantive: checked.ids.length > 0 && !checked.preferNotToSay,
    });
  }
  if (errors.length > 0) fail(errors);
  for (const write of writes) {
    const consent = write.set.needsConsent;
    if (write.substantive && consent && !writer.consents.has(consent)) {
      throw new ProblemError('consent_missing', {
        detail: `${write.setKey} needs a current ${consent} consent`,
      });
    }
  }
  if (writes.some((write) => write.substantive && write.set.premiumOnly) && !writer.verified) {
    throw new ProblemError('entitlement', {
      detail: 'Premium sections are open to verified members',
      entitlement: 'profile.premium_sections',
    });
  }
  return writes.map(({ setKey, optionIds }) => ({ setKey, optionIds }));
};

/** One preference section as `GET /v1/me/preference-sets` answers it (P-0779). */
export interface PreferenceSet {
  key: string;
  label_key: string;
  question_key: string | null;
  multi_select: boolean;
  max_select: number | null;
  can_be_dealbreaker: boolean;
  premium_only: boolean;
}

/**
 * The sets P3 asks about (GAP-MOD04-49): `in_preferences`, in the catalogue's order, and a set
 * that needs a consent only while the member's latest record of it is a grant (rule 4), so a
 * member who never consented, or withdrew, is not shown that section at all.
 */
export const preferenceSetsFor = (catalogue: Catalogue, writer: Writer): PreferenceSet[] =>
  [...catalogue.values()]
    .filter((set) => set.inPreferences)
    .filter((set) => set.needsConsent === null || writer.consents.has(set.needsConsent))
    .sort((a, b) => a.sort - b.sort || a.key.localeCompare(b.key))
    .map((set) => ({
      key: set.key,
      label_key: set.labelKey,
      question_key: set.questionKey,
      multi_select: set.multiSelect,
      max_select: set.maxSelect,
      can_be_dealbreaker: set.canBeDealbreaker,
      premium_only: set.premiumOnly,
    }));
