import type { FieldError } from '@1minitman/contracts';
import { ProblemError } from '../../../platform/errors';
import { optionIdsOf, type Catalogue, type SetWrite, type Writer } from './options';

// P3 partner preferences (MOD-04-API-02, P-0385; MOD-04 plan §3.2 P3, §4.1; TRX-068). The
// document replaces the member's preferences as a whole.

export type Intention = 'long_term' | 'long_open_short' | 'short_term' | 'friends' | 'figuring_out';

export interface PreferencesDocument {
  show_me: 'men' | 'women' | 'both';
  age_min: number;
  age_max: number;
  max_distance_km: number;
  intentions: Intention[];
  verified_only: boolean;
  active_this_week: boolean;
  include_international: boolean;
  open_to_long_distance: boolean;
  open_to_relocating: boolean;
  open_when_travelling: boolean;
  options: Record<string, string[]>;
  dealbreakers: string[];
  languages: string[];
}

/** The defaults of `partner_preferences` (schema v3.4), for a member who never saved. */
export const DEFAULT_PREFERENCES: PreferencesDocument = {
  show_me: 'women',
  age_min: 18,
  age_max: 45,
  max_distance_km: 25,
  intentions: ['long_term', 'long_open_short'],
  verified_only: false,
  active_this_week: true,
  include_international: false,
  open_to_long_distance: false,
  open_to_relocating: false,
  open_when_travelling: false,
  options: {},
  dealbreakers: [],
  languages: [],
};

export interface PreferencesWrite {
  core: Omit<PreferencesDocument, 'options' | 'dealbreakers' | 'languages'>;
  options: SetWrite[];
  dealbreakers: string[];
  languages: string[];
}

const field = (path: string, code: FieldError['code'], message: string): FieldError => ({
  path,
  code,
  message,
});

/**
 * Checks a preferences document. Field errors (422): an option set not asked on P3, a
 * deal-breaker on a set that cannot be one, an option not in its set, a deal-breaker without options, an unknown language,
 * a repeated intention. Then deal-breakers (Premium) and international (Gold), accepted from a
 * verified member and used only while the entitlement is held (TRX-068), are 403 `entitlement`
 * for an unverified one.
 */
export const checkPreferences = (
  input: PreferencesDocument,
  catalogue: Catalogue,
  knownLanguages: ReadonlySet<string>,
  writer: Pick<Writer, 'verified'>,
): PreferencesWrite => {
  const errors: FieldError[] = [];
  if (new Set(input.intentions).size !== input.intentions.length) {
    errors.push(field('intentions', 'not_allowed', 'an intention is given twice'));
  }
  const options: SetWrite[] = [];
  for (const [setKey, keys] of Object.entries(input.options)) {
    const path = `options.${setKey}`;
    const set = catalogue.get(setKey);
    if (!set || !set.inPreferences) {
      errors.push(field(path, 'not_allowed', `${setKey} is not a preference question`));
      continue;
    }
    // "Open to" is a list of acceptable answers: any number of them, never "prefer not to say".
    const checked = optionIdsOf({ ...set, multiSelect: true, maxSelect: null }, keys, path);
    errors.push(...checked.errors);
    if (checked.preferNotToSay) {
      errors.push(field(path, 'not_allowed', '"prefer not to say" is not a preference'));
    }
    options.push({ setKey, optionIds: checked.ids });
  }
  const dealbreakers = [...new Set(input.dealbreakers)];
  if (dealbreakers.length !== input.dealbreakers.length) {
    errors.push(field('dealbreakers', 'not_allowed', 'a set is given twice'));
  }
  for (const setKey of dealbreakers) {
    if (catalogue.get(setKey)?.canBeDealbreaker !== true) {
      errors.push(field('dealbreakers', 'not_allowed', `${setKey} cannot be a deal-breaker`));
    } else if (!(input.options[setKey]?.length ?? 0)) {
      errors.push(
        field(`dealbreakers`, 'not_allowed', `${setKey} needs options to be a deal-breaker`),
      );
    }
  }
  const languages = [...new Set(input.languages)];
  if (languages.length !== input.languages.length) {
    errors.push(field('languages', 'not_allowed', 'a language is given twice'));
  }
  for (const code of languages) {
    if (!knownLanguages.has(code)) {
      errors.push(field('languages', 'not_allowed', `${code} is not a language`));
    }
  }
  if (errors.length > 0) throw new ProblemError('validation', { errors });
  if (!writer.verified && (dealbreakers.length > 0 || input.include_international)) {
    throw new ProblemError('entitlement', {
      detail: 'Deal-breakers and international are open to verified members',
      entitlement: dealbreakers.length > 0 ? 'profile.premium_sections' : 'discovery.international',
    });
  }
  const { options: _options, dealbreakers: _dealbreakers, languages: _languages, ...core } = input;
  return { core, options, dealbreakers, languages };
};
