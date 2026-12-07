import type { Tier } from '@1minitman/ui-web';

/**
 * Sample records for the design gallery. Every name, id and number here is made up; nothing
 * comes from a real member. These stand in for API data, so they are not catalogue text.
 */
export interface SampleMember {
  id: string;
  name: string;
  city: string;
  tier: Tier;
  status: 'active' | 'pending' | 'banned';
  reports: number;
  joined: string;
}

export const SAMPLE_MEMBERS: SampleMember[] = [
  {
    id: '3f2a',
    name: 'Adaeze',
    city: 'Lagos',
    tier: 'gold',
    status: 'active',
    reports: 0,
    joined: '2 Aug 2026',
  },
  {
    id: '91c4',
    name: 'Tobi',
    city: 'Lagos',
    tier: 'premium',
    status: 'active',
    reports: 1,
    joined: '9 Aug 2026',
  },
  {
    id: '7d10',
    name: 'Zara',
    city: 'Abuja',
    tier: 'black-badge',
    status: 'pending',
    reports: 0,
    joined: '14 Aug 2026',
  },
  {
    id: '5a07',
    name: 'Ifeoma',
    city: 'Enugu',
    tier: 'basic',
    status: 'banned',
    reports: 4,
    joined: '21 Aug 2026',
  },
  {
    id: '7b2e',
    name: 'Kunle',
    city: 'Ibadan',
    tier: 'basic',
    status: 'active',
    reports: 0,
    joined: '30 Aug 2026',
  },
];

export const SAMPLE_REQUEST_ID = 'req_7Hk291c';
export const SAMPLE_HASH = 'sha256:9c1e4b7a02d6f8e1';
export const SAMPLE_APPROVAL_ID = '…a91c';
export const SAMPLE_PHONE = { masked: '+234 ••• ••• 0000', revealed: '+234 000 000 0000' };

export const SAMPLE_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
export const SAMPLE_LINE = [
  { name: 'Lagos', values: [190, 184, 205, 212, 230, 248, 241] },
  { name: 'Abuja', values: [108, 115, 111, 124, 131, 140, null] },
];
export const SAMPLE_BARS = [{ name: 'Intros', values: [412, 455, 438, 470, 520, 610, 580] }];
export const SAMPLE_STACK = [
  { name: 'Text', values: [372, 404, 398, 420, 455, 540, 512] },
  { name: 'Voice', values: [40, 51, 40, 50, 65, 70, 68] },
];
export const SAMPLE_FUNNEL = {
  steps: ['Signed up', 'Profile done', 'First like', 'First intro'],
  series: [{ name: 'Members', values: [2000, 1480, 910, 500] }],
};
export const SAMPLE_COHORTS = {
  weeks: ['Wk 0', 'Wk 1', 'Wk 2', 'Wk 3'],
  series: [
    { name: '2 Nov', values: [100, 62, 48, 41] },
    { name: '9 Nov', values: [100, 58, 44, null] },
    { name: '16 Nov', values: [100, 60, null, null] },
  ],
};

export const SAMPLE_DIFF = [
  { path: 'intro.daily_cap', field: 'intro.daily_cap', before: '25', after: '50' },
  { path: 'intro.window_seconds', field: 'intro.window_seconds', before: '60', after: '60' },
  { path: 'intro.voice_enabled', field: 'intro.voice_enabled', after: 'true' },
  { path: 'intro.legacy_mode', field: 'intro.legacy_mode', before: 'true' },
];

export const SAMPLE_HISTORY = [
  {
    id: '3',
    title: 'Gold started',
    actor: 'Billing',
    time: '12 Sep 2026, 09:14 WAT',
    dateTime: '2026-09-12T08:14:00Z',
  },
  {
    id: '2',
    title: 'Black Badge verified',
    actor: 'Sample admin',
    time: '3 Sep 2026, 16:40 WAT',
    dateTime: '2026-09-03T15:40:00Z',
  },
  {
    id: '1',
    title: 'Account created',
    time: '2 Aug 2026, 11:02 WAT',
    dateTime: '2026-08-02T10:02:00Z',
  },
];

export const SAMPLE_CATEGORIES = ['Safety', 'Billing', 'Account'];
