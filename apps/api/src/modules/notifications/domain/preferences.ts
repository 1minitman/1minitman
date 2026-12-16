import type {
  NotificationPreferences,
  NotificationPreferencesUpdate,
  PreferenceChannel,
  PushPermissionSummary,
} from '@1minitman/contracts';
import { ProblemError } from '../../../platform/errors';

// NT1 rules of MOD-11-API-03 (MOD-11 rules 4–9; TRX-190). Pure: the catalogue, the member's
// choices and consent come in; the answer or the rows to write come out.

/** One category with the switches it offers (TRX-190 (1), (2)). */
export interface CategoryOffer {
  key: string;
  labelKey: string;
  isTransactional: boolean;
  isMarketing: boolean;
  defaults: Record<PreferenceChannel, boolean>;
  /** The channels its active templates use, among push and e-mail, in that order. */
  channels: PreferenceChannel[];
  /** The offered channels that one of its active templates requires. */
  required: PreferenceChannel[];
}

export interface MemberChoices {
  /** `notification_preferences` rows: `${category}:${channel}` → enabled. */
  switches: ReadonlyMap<string, boolean>;
  quietHours: { enabled: boolean; start: string; end: string };
  discreetMode: boolean;
  marketingConsent: boolean;
  /** `os_permission` of each active push token. */
  tokenPermissions: readonly string[];
}

export const switchKey = (category: string, channel: PreferenceChannel) => `${category}:${channel}`;

export const isLocked = (offer: CategoryOffer, channel: PreferenceChannel) =>
  offer.isTransactional || offer.required.includes(channel);

/** TRX-190 (8). */
export const pushPermissionOf = (permissions: readonly string[]): PushPermissionSummary => {
  if (permissions.some((p) => p === 'granted' || p === 'provisional')) return 'granted';
  if (permissions.includes('denied')) return 'denied';
  return 'not_registered';
};

/** Rules 4–6: the member's choice, else the default; locked on; marketing needs consent. */
export const effectiveValue = (
  offer: CategoryOffer,
  channel: PreferenceChannel,
  choices: Pick<MemberChoices, 'switches' | 'marketingConsent'>,
): boolean => {
  if (isLocked(offer, channel)) return true;
  const value = choices.switches.get(switchKey(offer.key, channel)) ?? offer.defaults[channel];
  return offer.isMarketing ? value && choices.marketingConsent : value;
};

export const preferencesOut = (
  offers: readonly CategoryOffer[],
  choices: MemberChoices,
): NotificationPreferences => ({
  categories: offers.map((offer) => ({
    key: offer.key,
    label_key: offer.labelKey,
    is_transactional: offer.isTransactional,
    is_marketing: offer.isMarketing,
    switches: offer.channels.map((channel) => ({
      channel,
      enabled: effectiveValue(offer, channel, choices),
      locked: isLocked(offer, channel),
    })),
  })),
  quiet_hours: { ...choices.quietHours },
  discreet_mode: choices.discreetMode,
  marketing_consent: choices.marketingConsent,
  push_permission: pushPermissionOf(choices.tokenPermissions),
});

/** A `notification_preferences` row to upsert. */
export interface SwitchWrite {
  category: string;
  channel: PreferenceChannel;
  enabled: boolean;
}

const invalid = (path: string, message: string) =>
  new ProblemError('validation', { errors: [{ path, code: 'not_allowed', message }] });

/**
 * TRX-190 (2)–(6): checks a change against the catalogue and the member's consent, in this
 * order: 422 (unknown category, channel not offered, the same switch twice, an empty quiet-hours
 * window), then 409 `category_locked`, then 403 `consent_missing`. Returns the switch rows to
 * write: a locked switch turned on is accepted and not stored.
 */
export const planChanges = (
  offers: readonly CategoryOffer[],
  update: NotificationPreferencesUpdate,
  current: Pick<MemberChoices, 'quietHours' | 'marketingConsent'>,
): SwitchWrite[] => {
  const byKey = new Map(offers.map((offer) => [offer.key, offer]));
  const changes = update.preferences ?? [];
  const seen = new Set<string>();
  changes.forEach((change, index) => {
    const offer = byKey.get(change.category);
    if (!offer) throw invalid(`preferences.${index}.category`, 'Unknown category');
    if (!offer.channels.includes(change.channel)) {
      throw invalid(`preferences.${index}.channel`, 'The category has no switch for this channel');
    }
    const key = switchKey(change.category, change.channel);
    if (seen.has(key)) throw invalid(`preferences.${index}`, 'The same switch is named twice');
    seen.add(key);
  });
  if (update.quiet_hours) {
    const start = update.quiet_hours.start ?? current.quietHours.start;
    const end = update.quiet_hours.end ?? current.quietHours.end;
    if (start === end) {
      throw invalid(
        update.quiet_hours.end === undefined ? 'quiet_hours.start' : 'quiet_hours.end',
        'Quiet hours cannot start when they end; turn them off instead',
      );
    }
  }
  const writes: SwitchWrite[] = [];
  for (const change of changes) {
    const offer = byKey.get(change.category)!;
    if (isLocked(offer, change.channel)) {
      if (!change.enabled) {
        throw new ProblemError('category_locked', {
          detail: `${change.channel} for ${change.category} cannot be switched off`,
        });
      }
      continue;
    }
    writes.push({ category: change.category, channel: change.channel, enabled: change.enabled });
  }
  const marketingOn = writes.some((w) => w.enabled && byKey.get(w.category)!.isMarketing);
  if (marketingOn && !current.marketingConsent) {
    throw new ProblemError('consent_missing', {
      detail: 'Marketing notifications need a current marketing consent',
    });
  }
  return writes;
};
