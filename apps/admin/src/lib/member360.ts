import {
  MEMBER_360_SECTIONS,
  MEMBER_360_TABS,
  type Member360Tab,
  type MemberReveal,
  type MemberRevealRequest,
} from '@1minitman/contracts';

// The A10 Member 360 screen (MOD-05-ADM-02, P-0689; MOD-05 plan §3.2 A10, §5): pure helpers for
// the tabs, the cells and the reveal. The API is the source of truth for what a tab holds and
// who may open it; the console only hides what it knows the admin cannot open.

/**
 * Each tab's permission, as `GET /admin/v1/members/{id}/{tab}` checks it
 * (`MEMBER_360_TAB_PERMISSIONS` in the contract's routes, which the console does not bundle).
 * A tab the admin cannot open is hidden; the API answers 403 or 404 anyway.
 */
export const TAB_PERMISSIONS = {
  profile: 'users.read',
  media: 'users.read',
  prompts: 'users.read',
  verification: 'users.read',
  devices: 'users.read',
  consents: 'users.read',
  audit: 'audit.read',
  billing: 'billing.read',
  safety: 'users.read',
  connections: 'users.read',
  notifications: 'users.read',
  support: 'support.tickets',
  'data-requests': 'users.read',
  timeline: 'users.read',
} as const satisfies Record<Member360Tab, string>;

/** The console's tabs: the overview (from `GET /members/{id}`) first, then the API's tabs. */
export type ScreenTab = 'overview' | Member360Tab;
export const SCREEN_TABS: readonly ScreenTab[] = ['overview', ...MEMBER_360_TABS];

/** The tabs the admin may open, in order. */
export const visibleTabs = (holds: (permission: string) => boolean): ScreenTab[] =>
  SCREEN_TABS.filter((tab) => tab === 'overview' || holds(TAB_PERMISSIONS[tab]));

/** The `?tab=` of the URL: one of the screen's tabs, else the overview. */
export const tabOf = (raw: unknown): ScreenTab =>
  SCREEN_TABS.find((tab) => tab === raw) ?? 'overview';

/** The sections of a tab, in the order the contract lists them. */
export const sectionsOf = (tab: Member360Tab): readonly string[] => MEMBER_360_SECTIONS[tab];

export type Cell =
  | { kind: 'empty' }
  | { kind: 'text'; text: string }
  | { kind: 'time'; iso: string; text: string }
  | { kind: 'flag'; value: boolean }
  | { kind: 'list'; items: string[] }
  | { kind: 'pairs'; pairs: [string, string][] };

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

const plain = (value: unknown): string =>
  value === null || value === undefined
    ? '—'
    : typeof value === 'object'
      ? JSON.stringify(value)
      : String(value);

/**
 * How a field's value reads in a section: null as a dash, an instant as its date and time (UTC),
 * a list as its items, an object as key and value pairs. The value is shown exactly as the API
 * sent it, masked or not: the console never unmasks anything itself.
 */
export const cellOf = (value: unknown): Cell => {
  if (value === null || value === undefined || value === '') return { kind: 'empty' };
  if (typeof value === 'boolean') return { kind: 'flag', value };
  if (typeof value === 'string' && ISO.test(value)) {
    return { kind: 'time', iso: value, text: value.slice(0, 16).replace('T', ' ') };
  }
  if (Array.isArray(value)) return { kind: 'list', items: value.map(plain) };
  if (typeof value === 'object') {
    return {
      kind: 'pairs',
      pairs: Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        plain(item),
      ]),
    };
  }
  return { kind: 'text', text: String(value) };
};

/** The fields of a row the console shows: every field the API sent, the media URL ones aside. */
export const shownFields = (row: Record<string, unknown>): string[] =>
  Object.keys(row).filter((key) => key !== 'url' && key !== 'url_expires_at');

/** What a reveal opens: the member's own field, or a field of one of their devices or consents. */
export type RevealTarget =
  | { kind: 'member'; field: 'email' | 'phone' | 'birth_date' | 'first_name' | 'last_name' }
  | { kind: 'device'; field: 'last_ip' }
  | { kind: 'consent'; field: 'ip' | 'user_agent' };

/**
 * The masked fields that have a Reveal control, by tab and section (MOD-05 plan §3.2 A10, rule
 * 3). Other masked fields (a session's address, a sign-in attempt's) are shown masked only.
 */
export const revealTargetOf = (
  tab: ScreenTab,
  section: string,
  field: string,
): RevealTarget | null => {
  if (tab === 'overview' && section === 'summary') {
    if (field === 'email' || field === 'first_name' || field === 'last_name') {
      return { kind: 'member', field };
    }
  }
  if (tab === 'profile' && section === 'profile' && field === 'age') {
    return { kind: 'member', field: 'birth_date' };
  }
  if (tab === 'verification' && section === 'phones' && field === 'phone') {
    return { kind: 'member', field: 'phone' };
  }
  if (tab === 'devices' && section === 'devices' && field === 'last_ip') {
    return { kind: 'device', field: 'last_ip' };
  }
  if (tab === 'consents' && section === 'history' && (field === 'ip' || field === 'user_agent')) {
    return { kind: 'consent', field };
  }
  return null;
};

/** The body of `POST /admin/v1/members/{id}/pii/reveal` for a target, its row and the reason. */
export const revealBody = (
  target: RevealTarget,
  rowId: string | undefined,
  reason: string,
): MemberRevealRequest => {
  if (target.kind === 'member') return { fields: [target.field], reason };
  if (!rowId) throw new Error('a row reveal needs the row id');
  return target.kind === 'device'
    ? { target: { device_id: rowId }, fields: [target.field], reason }
    : { target: { consent_id: rowId }, fields: [target.field], reason };
};

/** Whole seconds until the reveal window closes; 0 once it has. */
export const secondsLeft = (revealUntil: string, now: number) =>
  Math.max(0, Math.ceil((Date.parse(revealUntil) - now) / 1000));

/** A signed media URL that has passed its expiry, so the tab is read again for a fresh one. */
export const urlExpired = (expiresAt: string | null | undefined, now: number) =>
  expiresAt !== null && expiresAt !== undefined && Date.parse(expiresAt) <= now;

/** A revealed value and when it is masked again. */
export interface Revealed {
  value: string | null;
  until: string;
}

/**
 * One reveal: sends the request and answers the single value asked for. The value is never put in
 * a query or mutation cache, never stored and never logged: the caller keeps it in component
 * state until `until`, then drops it (rule 3; the A10 reveal window).
 */
export const revealValue = async (
  send: (body: MemberRevealRequest) => Promise<MemberReveal>,
  target: RevealTarget,
  rowId: string | undefined,
  reason: string,
): Promise<Revealed> => {
  const answer = await send(revealBody(target, rowId, reason));
  const fields = answer.fields as Record<string, string | null | undefined>;
  return { value: fields[target.field] ?? null, until: answer.reveal_until };
};
