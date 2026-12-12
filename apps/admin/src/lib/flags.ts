import {
  AdminFlagCreateSchema,
  type AdminFlagOverrideSchema,
  type AdminFlagPatchSchema,
  type AdminFlagSchema,
  type FlagRulesSchema,
} from '@1minitman/contracts';
import type { z } from 'zod';
import { t, type MessageKey } from './i18n';
import { LIMITS } from './rbac';

// The A31a/b/k flags (MOD-02-ADM-01a): pure helpers for the list, the editor and its requests.
// The bounds are the contract's (`AdminFlagCreateSchema`, `FlagRulesSchema`). Every change is a
// request a second admin approves (GAP-MOD02-18), except turning an enabled kill switch off,
// which runs at once (rule 7). Role rules have no field on the board: they are shown and sent
// back exactly as they are (GAP-MOD02-47).

export type Flag = z.infer<typeof AdminFlagSchema>;
export type FlagOverride = z.infer<typeof AdminFlagOverrideSchema>;
export type FlagRules = z.infer<typeof FlagRulesSchema>;
export type FlagCreateBody = z.output<typeof AdminFlagCreateSchema>;
export type FlagPatchBody = z.input<typeof AdminFlagPatchSchema>;

export const FLAG_FILTERS = ['all', 'on', 'off', 'kill'] as const;
export type FlagFilter = (typeof FLAG_FILTERS)[number];

export const FLAG_PLATFORMS = ['ios', 'android', 'web'] as const;
export type FlagPlatform = (typeof FLAG_PLATFORMS)[number];

const SEMVER = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const COUNTRY = /^[A-Z]{2}$/;
export const DESCRIPTION = { min: 1, max: 500 } as const;

/** Flags by key, A to Z, as the board sorts them. */
export const sortFlags = (flags: readonly Flag[]) =>
  [...flags].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

/** The board's All · On · Off · Kill switches. */
export const filterFlags = (flags: readonly Flag[], filter: FlagFilter) =>
  flags.filter((flag) =>
    filter === 'on'
      ? flag.enabled
      : filter === 'off'
        ? !flag.enabled
        : filter === 'kill'
          ? flag.is_kill_switch
          : true,
  );

/** "Turn off now" is offered on a kill switch that is on, and nowhere else (rule 7). */
export const canKill = (flag: Pick<Flag, 'enabled' | 'is_kill_switch'>) =>
  flag.is_kill_switch && flag.enabled;

const strings = (value: unknown) =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

const PLATFORM_LABEL: Record<FlagPlatform, MessageKey> = {
  ios: 'admin.flags.platform_ios',
  android: 'admin.flags.platform_android',
  web: 'admin.flags.platform_web',
};
export const platformLabel = (platform: string) =>
  platform in PLATFORM_LABEL ? t(PLATFORM_LABEL[platform as FlagPlatform]) : platform;

const versionOf = (rules: Flag['rules']) => {
  const value = rules.app_version;
  if (!value || typeof value !== 'object') return { min: '', max: '' };
  const { min, max } = value as { min?: unknown; max?: unknown };
  return { min: typeof min === 'string' ? min : '', max: typeof max === 'string' ? max : '' };
};

/** The rules as short phrases, in the board's order; an empty list means everyone. */
export const rulePhrases = (rules: Flag['rules']) => {
  const phrases: string[] = [];
  const platforms = strings(rules.platforms);
  if (platforms.length > 0) {
    phrases.push(
      t('admin.flags.rule_platforms', { value: platforms.map(platformLabel).join(', ') }),
    );
  }
  const version = versionOf(rules);
  if (version.min || version.max) {
    phrases.push(
      t('admin.flags.rule_version', {
        from: version.min || t('admin.flags.version_any'),
        to: version.max || t('admin.flags.version_latest'),
      }),
    );
  }
  const countries = strings(rules.countries);
  if (countries.length > 0) {
    phrases.push(t('admin.flags.rule_countries', { value: countries.join(', ') }));
  }
  const roles = strings(rules.roles);
  if (roles.length > 0) phrases.push(t('admin.flags.rule_roles', { value: roles.join(', ') }));
  return phrases;
};

/** "Who gets it": the share, then the rules (GAP-MOD02-41: no waitlist count). */
export const whoGetsIt = (flag: Pick<Flag, 'enabled' | 'rollout_percent' | 'rules'>) => {
  if (!flag.enabled) return t('admin.flags.who_nobody');
  const phrases = rulePhrases(flag.rules);
  const share = t('admin.flags.who_share', { percent: flag.rollout_percent });
  return phrases.length === 0
    ? t('admin.flags.who_everyone', { share })
    : `${share} · ${phrases.join(' · ')}`;
};

/** The editor's working copy of a flag. `roles` is carried, never edited (GAP-MOD02-47). */
export interface FlagDraft {
  key: string;
  description: string;
  enabled: boolean;
  rollout: string;
  platforms: FlagPlatform[];
  /** Country codes as typed: commas or spaces between them. */
  countries: string;
  versionMin: string;
  versionMax: string;
  isKillSwitch: boolean;
  reason: string;
  roles: string[];
}

export const newFlagDraft = (): FlagDraft => ({
  key: '',
  description: '',
  enabled: false,
  rollout: '0',
  platforms: [],
  countries: '',
  versionMin: '',
  versionMax: '',
  isKillSwitch: false,
  reason: '',
  roles: [],
});

export const flagDraft = (flag: Flag): FlagDraft => {
  const version = versionOf(flag.rules);
  return {
    key: flag.key,
    description: flag.description,
    enabled: flag.enabled,
    rollout: String(flag.rollout_percent),
    platforms: strings(flag.rules.platforms).filter((item): item is FlagPlatform =>
      (FLAG_PLATFORMS as readonly string[]).includes(item),
    ),
    countries: strings(flag.rules.countries).join(', '),
    versionMin: version.min,
    versionMax: version.max,
    isKillSwitch: flag.is_kill_switch,
    reason: '',
    roles: strings(flag.rules.roles),
  };
};

export const countryCodes = (text: string) =>
  text
    .split(/[\s,]+/)
    .map((item) => item.trim().toUpperCase())
    .filter((item) => item.length > 0);

const semverParts = (value: string) => value.split('.').map(Number);
/** Negative when `a` is earlier than `b`, as app versions compare. */
export const compareVersions = (a: string, b: string) => {
  const [x, y] = [semverParts(a), semverParts(b)];
  for (let index = 0; index < 3; index += 1) {
    const difference = (x[index] ?? 0) - (y[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
};

/** The rules the draft describes; every field left out means "anyone" (TRX-128). */
export const draftRules = (draft: FlagDraft): FlagRules => {
  const rules: FlagRules = {};
  if (draft.platforms.length > 0) {
    rules.platforms = FLAG_PLATFORMS.filter((item) => draft.platforms.includes(item));
  }
  const countries = countryCodes(draft.countries);
  if (countries.length > 0) rules.countries = countries;
  if (draft.roles.length > 0) rules.roles = draft.roles as NonNullable<FlagRules['roles']>;
  const min = draft.versionMin.trim();
  const max = draft.versionMax.trim();
  if (min || max) rules.app_version = { ...(min ? { min } : {}), ...(max ? { max } : {}) };
  return rules;
};

export type FlagField = 'key' | 'description' | 'rollout' | 'countries' | 'version' | 'reason';

const reasonOk = (value: string) => {
  const length = [...value.trim()].length;
  return length >= LIMITS.reason.min && length <= LIMITS.reason.max;
};

const rolloutOf = (text: string) => {
  const trimmed = text.trim();
  if (!/^\d{1,3}$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return value <= 100 ? value : undefined;
};

/** What to fix before the draft is sent, in the order of the form. */
export const flagErrors = (draft: FlagDraft, mode: 'create' | 'edit') => {
  const errors: { field: FlagField; message: MessageKey }[] = [];
  if (mode === 'create' && !AdminFlagCreateSchema.shape.key.safeParse(draft.key.trim()).success) {
    errors.push({ field: 'key', message: 'admin.flags.error_key' });
  }
  const description = [...draft.description.trim()].length;
  if (description < DESCRIPTION.min || description > DESCRIPTION.max) {
    errors.push({ field: 'description', message: 'admin.flags.error_description' });
  }
  if (rolloutOf(draft.rollout) === undefined) {
    errors.push({ field: 'rollout', message: 'admin.flags.error_rollout' });
  }
  if (!countryCodes(draft.countries).every((code) => COUNTRY.test(code))) {
    errors.push({ field: 'countries', message: 'admin.flags.error_countries' });
  }
  const min = draft.versionMin.trim();
  const max = draft.versionMax.trim();
  if ((min && !SEMVER.test(min)) || (max && !SEMVER.test(max))) {
    errors.push({ field: 'version', message: 'admin.flags.error_version' });
  } else if (min && max && compareVersions(max, min) < 0) {
    errors.push({ field: 'version', message: 'admin.flags.error_version_order' });
  }
  if (!reasonOk(draft.reason))
    errors.push({ field: 'reason', message: 'admin.builder.error_reason' });
  return errors;
};

/** `POST /config/flags`: always a request for approval (GAP-MOD02-18). */
export const createBody = (draft: FlagDraft): FlagCreateBody => ({
  key: draft.key.trim(),
  description: draft.description.trim(),
  enabled: draft.enabled,
  rollout_percent: rolloutOf(draft.rollout) ?? 0,
  rules: draftRules(draft),
  is_kill_switch: draft.isKillSwitch,
  reason: draft.reason.trim(),
});

/** Same keys in any order, same values: rules read back from the API keep their own order. */
const sameValue = (a: unknown, b: unknown): boolean => {
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => sameValue(item, b[index]))
    );
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const left = Object.keys(a);
    const right = Object.keys(b);
    return (
      left.length === right.length &&
      left.every((key) => sameValue((a as never)[key], (b as never)[key]))
    );
  }
  return a === b;
};

/**
 * `PATCH /config/flags/{key}`: only what changed, with the reason; undefined when nothing did.
 * The rules go whole when any rule changed, role rules included as they were.
 */
export const patchBody = (draft: FlagDraft, flag: Flag): FlagPatchBody | undefined => {
  const body: Omit<FlagPatchBody, 'reason'> = {};
  const description = draft.description.trim();
  if (description !== flag.description) body.description = description;
  if (draft.enabled !== flag.enabled) body.enabled = draft.enabled;
  const rollout = rolloutOf(draft.rollout);
  if (rollout !== undefined && rollout !== flag.rollout_percent) body.rollout_percent = rollout;
  const rules = draftRules(draft);
  if (!sameValue(rules, flag.rules)) body.rules = rules;
  return Object.keys(body).length === 0 ? undefined : { ...body, reason: draft.reason.trim() };
};

/** The kill: `enabled: false` alone, with the reason; it runs at once (rule 7). */
export const killBody = (reason: string): FlagPatchBody => ({
  enabled: false,
  reason: reason.trim(),
});
