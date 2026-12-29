// The copy contract of every notification template (MOD-11-DB-01c, TRX-176): which keys each
// template has in the catalogue and which arguments its copy takes. The module that enqueues a
// template passes exactly these arguments (as strings) in the outbox row's params; delivery
// renders simple `{name}` arguments only, with no plural or select (GAP-MOD11-19).
//
// Keys: `nNN.title` and `nNN.body` (push title and body, or e-mail subject and body);
// `nNN.email.subject` and `nNN.email.body` where NT3 has e-mail copy of its own, unused until
// MOD-11-WRK-followup-email-copy (GAP-MOD11-67). Source: board NT4 (N01 to N22), or provisional
// copy written from the trigger and the deep link (GAP-MOD11-05, GAP-MOD11-68; N39's from
// GAP-MOD02-15), or a placeholder: copy written only so the pipeline runs before the owner's text,
// which production must not send (W09, GAP-MOD15-15).

export type TemplateCode = `${'N' | 'W'}${string}`;

export interface TemplateCopy {
  arguments: readonly NotificationArgument[];
  /** Has `nNN.email.subject` and `nNN.email.body` (NT3). */
  email: boolean;
  source: 'nt4' | 'provisional' | 'placeholder';
}

/**
 * Every argument any template takes, with a sample for tests and previews, what it holds and,
 * where it is a setting, the remote-config key the enqueuer reads (GAP-MOD11-65, -66).
 */
export const NOTIFICATION_ARGUMENTS = {
  name: {
    sample: 'Zara',
    meaning: 'A person’s first name (the other member, the sender, the inviter)',
  },
  hours: {
    sample: '24',
    meaning: 'Hours (N03: intro.window_hours; N37: admin.invite_valid_hours)',
  },
  seconds: { sample: '60', meaning: 'Seconds of the 1-Minute Intro (intro.seconds)' },
  message: { sample: 'Haha that’s so true', meaning: 'The start of a chat message (N06)' },
  group: { sample: 'Lagos Foodies', meaning: 'A group’s name' },
  event: { sample: 'brunch', meaning: 'A group event’s name' },
  when: { sample: 'Saturday 11:00', meaning: 'An event’s day and time, in the member’s zone' },
  place: { sample: 'Terra Kulture', meaning: 'An event’s venue' },
  count: { sample: '14', meaning: 'A number (N08: people going; N10: discovery.daily_cap.basic)' },
  plan: { sample: 'Gold', meaning: 'A plan’s name, from plan.* in the member’s locale' },
  amount: { sample: '$9.75', meaning: 'A price with its currency' },
  receipt: { sample: '1MM-2026-R60417', meaning: 'A receipt number' },
  days: { sample: '7', meaning: 'Days of the renewal retry window (billing.grace_days)' },
  date: { sample: '1 Dec 2026', meaning: 'A day, in the member’s locale' },
  until: { sample: '24 Nov 2026', meaning: 'The last day of the renewal retry window' },
  store: {
    sample: 'the App Store',
    meaning: 'Where the plan is billed (the App Store, Google Play)',
  },
  device: { sample: 'Tecno Spark 10', meaning: 'A device’s name' },
  city: { sample: 'Abuja', meaning: 'A city (approximate for a sign-in)' },
  code: { sample: '482913', meaning: 'A six-digit code' },
  minutes: { sample: '10', meaning: 'Minutes a code is valid (otp.ttl_minutes)' },
  reference: { sample: 'C-20481', meaning: 'A form submission’s reference' },
  role: { sample: 'Product designer', meaning: 'A job’s title' },
  photos: {
    sample: ' It includes 2 photos, and confirming agrees to them being used too.',
    meaning:
      'W08: how many photos a shared story includes (`w08.photos`, rendered by the enqueuer, after a space), or empty when none (P-1179)',
  },
  link: {
    sample: 'https://1minitman.com/waitlist/confirm?t=sample',
    meaning:
      'The deep link or web URL the message points to, filled by the enqueuer (plain text until MOD-11-WRK-followup-email-copy)',
  },
} as const satisfies Record<string, { sample: string; meaning: string }>;

export type NotificationArgument = keyof typeof NOTIFICATION_ARGUMENTS;

/** The 48 templates of `notification_templates` (N01 to N39, W01 to W09), in code order. */
export const TEMPLATE_COPY: Record<TemplateCode, TemplateCopy> = {
  N01: { arguments: [], email: false, source: 'nt4' },
  N02: { arguments: [], email: false, source: 'nt4' },
  N03: { arguments: ['name', 'hours'], email: false, source: 'nt4' },
  N04: { arguments: ['name', 'seconds'], email: false, source: 'nt4' },
  N05: { arguments: ['name'], email: false, source: 'nt4' },
  N06: { arguments: ['name', 'message'], email: false, source: 'nt4' },
  N07: { arguments: ['name'], email: false, source: 'nt4' },
  N08: { arguments: ['group', 'event', 'when', 'place', 'count'], email: false, source: 'nt4' },
  N09: { arguments: [], email: false, source: 'nt4' },
  N10: { arguments: ['count'], email: false, source: 'nt4' },
  N11: { arguments: ['name'], email: true, source: 'nt4' },
  N12: { arguments: [], email: true, source: 'nt4' },
  N13: { arguments: [], email: true, source: 'nt4' },
  N14: { arguments: ['plan', 'amount', 'receipt'], email: true, source: 'nt4' },
  N15: { arguments: ['plan', 'days', 'date', 'until'], email: true, source: 'nt4' },
  N16: { arguments: ['plan', 'amount', 'date', 'store'], email: true, source: 'nt4' },
  N17: { arguments: ['plan'], email: false, source: 'nt4' },
  N18: { arguments: ['device', 'city'], email: true, source: 'nt4' },
  N19: { arguments: [], email: false, source: 'nt4' },
  N20: { arguments: ['date'], email: true, source: 'nt4' },
  N21: { arguments: [], email: false, source: 'nt4' },
  N22: { arguments: [], email: false, source: 'nt4' },
  N23: { arguments: ['name'], email: false, source: 'provisional' },
  N24: { arguments: ['name'], email: false, source: 'provisional' },
  N25: { arguments: [], email: false, source: 'provisional' },
  N26: { arguments: ['plan', 'amount', 'date'], email: false, source: 'provisional' },
  N27: { arguments: [], email: false, source: 'provisional' },
  N28: { arguments: [], email: false, source: 'provisional' },
  N29: { arguments: [], email: false, source: 'provisional' },
  N30: { arguments: [], email: false, source: 'provisional' },
  N31: { arguments: ['group'], email: false, source: 'provisional' },
  N32: { arguments: ['group'], email: false, source: 'provisional' },
  N33: { arguments: ['name'], email: false, source: 'provisional' },
  N34: { arguments: [], email: false, source: 'provisional' },
  N35: { arguments: [], email: false, source: 'provisional' },
  N36: { arguments: [], email: false, source: 'provisional' },
  N37: { arguments: ['name', 'hours', 'link'], email: false, source: 'provisional' },
  N38: { arguments: ['link'], email: false, source: 'provisional' },
  N39: { arguments: ['code', 'minutes'], email: false, source: 'provisional' },
  W01: { arguments: ['code', 'link'], email: false, source: 'provisional' },
  W02: { arguments: ['city', 'link'], email: false, source: 'provisional' },
  W03: { arguments: ['link'], email: false, source: 'provisional' },
  W04: { arguments: ['reference'], email: false, source: 'provisional' },
  W05: { arguments: ['reference'], email: false, source: 'provisional' },
  W06: { arguments: ['role'], email: false, source: 'provisional' },
  W07: { arguments: ['role', 'name', 'link'], email: false, source: 'provisional' },
  // P-1179 (migration 0343): `photos`, the line on the story's photos (`w08.photos`), or empty.
  W08: { arguments: ['photos', 'link'], email: false, source: 'provisional' },
  // P-0871 (migration 0291): the investor document link; a placeholder until GAP-MOD15-15.
  W09: { arguments: ['link'], email: false, source: 'placeholder' },
};

/** The catalogue keys of a template, for example `['n14.title', 'n14.body', 'n14.email.subject', 'n14.email.body']`. */
export const templateKeys = (code: TemplateCode): string[] => {
  const prefix = code.toLowerCase();
  const keys = [`${prefix}.title`, `${prefix}.body`];
  if (TEMPLATE_COPY[code]?.email) keys.push(`${prefix}.email.subject`, `${prefix}.email.body`);
  return keys;
};

/**
 * Copy that fills a template's argument where no person or setting does: a key of its own in the
 * bundle and in `i18n_strings`, read by the enqueuer and passed as that argument's value (P-0307).
 * Plain text, no arguments of its own. Provisional (GAP-MOD11-05).
 */
export const ARGUMENT_COPY = {
  /** N37's `name` when the bootstrap invites the first admins: no admin asked for the invite. */
  'n37.inviter.team': { template: 'N37', argument: 'name' },
  /** N18's `device` when the device sent no model, by platform (P-0309, GAP-MOD03-90). */
  'n18.device.unknown.ios': { template: 'N18', argument: 'device' },
  'n18.device.unknown.android': { template: 'N18', argument: 'device' },
  /** Web, or a platform without a key of its own. */
  'n18.device.unknown.other': { template: 'N18', argument: 'device' },
  /** N18's `city` when the device's city is not known (P-0309, GAP-MOD03-90). */
  'n18.city.unknown': { template: 'N18', argument: 'city' },
} as const satisfies Record<string, { template: TemplateCode; argument: NotificationArgument }>;

/**
 * Copy the enqueuer renders with arguments of its own and passes, rendered, as one argument of a
 * template (P-1179, TRX-953): a key of its own in the bundle and in `i18n_strings` (migration
 * 0343), ICU, taking only the arguments listed. Unlike `ARGUMENT_COPY` it is not plain text.
 */
export const ARGUMENT_LINE_COPY = {
  /**
   * W08's `photos` when the share attached photos: a partner's confirmation covers them only when
   * the e-mail says so, with the count (coordinator, 28 Dec 2026). Placeholder (GAP-MOD15-38).
   */
  'w08.photos': { template: 'W08', argument: 'photos', arguments: ['count'] },
} as const satisfies Record<
  string,
  {
    template: TemplateCode;
    argument: NotificationArgument;
    arguments: readonly NotificationArgument[];
  }
>;

/**
 * The push text in discreet mode (MOD-11 rule 9, [CN notif-rules]; MOD-11-WRK-02a, TRX-191): it
 * replaces every push's title and body. Published in `i18n_strings` by migration 0044 with the
 * same `en` text. Plain text. Provisional until the owner's copy review (GAP-MOD11-73).
 */
export const DISCREET_COPY = {
  title: 'notif.discreet.title',
  body: 'notif.discreet.body',
} as const;

/** The sample value of each argument a template takes. */
export const sampleArguments = (code: TemplateCode): Record<string, string> =>
  Object.fromEntries(
    (TEMPLATE_COPY[code]?.arguments ?? []).map((name) => [
      name,
      NOTIFICATION_ARGUMENTS[name].sample,
    ]),
  );
