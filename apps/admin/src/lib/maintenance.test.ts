import { AdminMaintenanceCreateSchema } from '@1minitman/contracts';
import { describe, expect, test } from 'vitest';
import { formatDayTime } from '../auth/format';
import {
  askedWindow,
  bannerText,
  bannerTexts,
  kindLabel,
  liveWindow,
  maintenanceBody,
  maintenanceErrors,
  newMaintenanceDraft,
  openWindows,
  stateText,
  whatText,
  whenText,
  whereText,
  windowState,
  type I18nRow,
  type MaintenanceDraft,
  type MaintenanceWindow,
} from './maintenance';

const NOW = Date.parse('2026-12-10T21:10:00.000Z');
const REASON = 'Database upgrade before public launch.';

const window = (change: Partial<MaintenanceWindow> = {}): MaintenanceWindow => ({
  id: '00000000-0000-4000-8000-000000000001',
  kind: 'maintenance',
  platforms: ['web'],
  starts_at: '2026-12-10T21:00:00.000Z',
  ends_at: '2026-12-10T21:30:00.000Z',
  message_key: 'maint.web_reindex',
  status_page_url: null,
  read_only: true,
  approval_id: '00000000-0000-4000-8000-000000003a91',
  created_by: null,
  created_at: '2026-12-10T18:00:00.000Z',
  cancelled_at: null,
  is_active: true,
  ...change,
});

const draft = (change: Partial<MaintenanceDraft> = {}): MaintenanceDraft => ({
  ...newMaintenanceDraft(),
  startsAt: '2026-12-11T23:00',
  endsAt: '2026-12-12T00:30',
  messageKey: 'maint.db_upgrade',
  reason: REASON,
  ...change,
});

const row = (locale: 'en' | 'pcm' | 'fr', value: string, status: I18nRow['status']): I18nRow => ({
  key: 'maint.db_upgrade',
  locale,
  value,
  description: null,
  is_icu: false,
  status,
  max_length: null,
  updated_by: null,
  updated_at: '2026-12-10T10:00:00.000Z',
  reviewed_by: null,
  reviewed_at: null,
});

describe('words', () => {
  test('kind, read-only and where, in the board order', () => {
    expect(kindLabel('required_update')).toBe('Required update');
    expect(whatText(window())).toBe('Maintenance · read-only');
    expect(whatText(window({ read_only: false, kind: 'offline_banner' }))).toBe('Offline banner');
    expect(whereText(['web', 'ios', 'android'])).toBe('iOS, Android, Website');
  });

  test('when: a range, or open until ended', () => {
    const start = formatDayTime('2026-12-10T21:00:00.000Z');
    const end = formatDayTime('2026-12-10T21:30:00.000Z');
    expect(whenText(window())).toBe(`${start} to ${end}`);
    expect(whenText(window({ ends_at: null }))).toBe(`From ${start}, until ended`);
  });
});

describe('windowState', () => {
  test('live, scheduled, ended, and ended early', () => {
    expect(windowState(window(), NOW)).toBe('live');
    const later = window({ is_active: false, starts_at: '2026-12-11T23:00:00.000Z' });
    expect(windowState(later, NOW)).toBe('scheduled');
    expect(windowState(window({ is_active: false }), NOW)).toBe('ended');
    const early = window({ is_active: false, cancelled_at: '2026-12-10T21:14:00.000Z' });
    expect(windowState(early, NOW)).toBe('ended_early');
    expect(stateText(early, NOW)).toBe(`Ended early ${formatDayTime('2026-12-10T21:14:00.000Z')}`);
    const late = window({ is_active: false, cancelled_at: '2026-12-10T21:40:00.000Z' });
    expect(windowState(late, NOW)).toBe('ended');
    const open = window({
      ends_at: null,
      is_active: false,
      cancelled_at: '2026-12-10T21:40:00.000Z',
    });
    expect(windowState(open, NOW)).toBe('ended_early');
  });

  test('every state has its words', () => {
    expect(stateText(window(), NOW)).toBe('Live');
    expect(
      stateText(window({ is_active: false, starts_at: '2026-12-11T00:00:00.000Z' }), NOW),
    ).toBe('Scheduled');
    expect(stateText(window({ is_active: false }), NOW)).toBe('Ended');
  });

  test('open windows: live first, then scheduled by start; ended left out', () => {
    const live = window({ id: 'live' });
    const soon = window({ id: 'soon', is_active: false, starts_at: '2026-12-11T01:00:00.000Z' });
    const sooner = window({
      id: 'sooner',
      is_active: false,
      starts_at: '2026-12-10T23:00:00.000Z',
    });
    const over = window({ id: 'over', is_active: false });
    expect(openWindows([soon, over, sooner, live], NOW).map((item) => item.id)).toEqual([
      'live',
      'sooner',
      'soon',
    ]);
  });
});

describe('the header banner (GAP-MOD02-57)', () => {
  test('names the live window, where, until when, and read-only', () => {
    expect(liveWindow([window({ is_active: false }), window()])?.is_active).toBe(true);
    expect(liveWindow([window({ cancelled_at: '2026-12-10T21:05:00.000Z' })])).toBeUndefined();
    expect(bannerText(window())).toBe(
      `Maintenance live on Website until ${formatDayTime('2026-12-10T21:30:00.000Z')} · read-only mode`,
    );
    expect(bannerText(window({ ends_at: null, read_only: false, platforms: ['ios'] }))).toBe(
      'Maintenance live on iOS',
    );
  });
});

describe('bannerTexts (GAP-MOD02-56)', () => {
  test('each locale: ready when published, English when missing', () => {
    expect(
      bannerTexts([
        row('en', 'Back soon.', 'published'),
        row('pcm', 'We go come back.', 'reviewed'),
      ]),
    ).toEqual([
      { locale: 'en', ready: true, text: 'Back soon.' },
      { locale: 'pcm', ready: false, text: 'We go come back.' },
      { locale: 'fr', ready: false, text: 'Back soon.' },
    ]);
    expect(bannerTexts([])[0]).toEqual({ locale: 'en', ready: false, text: undefined });
  });
});

describe('the new-window form', () => {
  test('a complete draft has nothing to fix, and its body is what the contract takes', () => {
    expect(maintenanceErrors(draft(), NOW)).toEqual([]);
    const body = maintenanceBody(draft({ statusPageUrl: ' https://status.example.com ' }));
    expect(body).toEqual({
      kind: 'maintenance',
      platforms: ['ios', 'android', 'web'],
      starts_at: new Date('2026-12-11T23:00').toISOString(),
      ends_at: new Date('2026-12-12T00:30').toISOString(),
      message_key: 'maint.db_upgrade',
      status_page_url: 'https://status.example.com',
      read_only: false,
      reason: REASON,
    });
    expect(AdminMaintenanceCreateSchema.safeParse(body).success).toBe(true);
  });

  test('an open-ended window leaves out the end and the link; platforms keep board order', () => {
    const body = maintenanceBody(draft({ endsAt: '', platforms: ['web', 'ios'] }));
    expect(body.ends_at).toBeUndefined();
    expect(body.status_page_url).toBeUndefined();
    expect(body.platforms).toEqual(['ios', 'web']);
    expect(AdminMaintenanceCreateSchema.safeParse(body).success).toBe(true);
  });

  test('every field the API would refuse is named, in form order', () => {
    const fields = (change: Partial<MaintenanceDraft>) =>
      maintenanceErrors(draft(change), NOW).map((error) => error.field);
    expect(fields({ platforms: [] })).toEqual(['platforms']);
    expect(fields({ startsAt: '' })).toEqual(['starts_at']);
    expect(fields({ endsAt: 'soon' })).toEqual(['ends_at']);
    expect(maintenanceErrors(draft({ endsAt: '2026-12-11T22:00' }), NOW)).toEqual([
      { field: 'ends_at', message: 'admin.maintenance.error_ends_order' },
    ]);
    expect(
      maintenanceErrors(draft({ startsAt: '2026-12-01T10:00', endsAt: '2026-12-01T11:00' }), NOW),
    ).toEqual([{ field: 'ends_at', message: 'admin.maintenance.error_ends_past' }]);
    expect(fields({ messageKey: 'Maint Banner' })).toEqual(['message_key']);
    expect(fields({ statusPageUrl: 'status page' })).toEqual(['status_page_url']);
    expect(fields({ reason: 'shrt' })).toEqual(['reason']);
  });
});

describe('askedWindow: a window waiting, from its request (GAP-MOD02-48 rule)', () => {
  test('reads the window the request asks for', () => {
    expect(
      askedWindow({
        kind: 'maintenance',
        platforms: ['web', 'ios'],
        starts_at: '2026-12-11T23:00:00.000Z',
        ends_at: '2026-12-12T00:30:00.000Z',
        read_only: true,
      }),
    ).toEqual({
      kind: 'maintenance',
      platforms: ['ios', 'web'],
      starts_at: '2026-12-11T23:00:00.000Z',
      ends_at: '2026-12-12T00:30:00.000Z',
      read_only: true,
    });
    expect(
      askedWindow({ kind: 'offline_banner', platforms: ['ios'], starts_at: '2026-12-11T23:00Z' }),
    ).toEqual({
      kind: 'offline_banner',
      platforms: ['ios'],
      starts_at: '2026-12-11T23:00Z',
      read_only: false,
    });
  });

  test('a payload that is not a window gives nothing', () => {
    expect(askedWindow({})).toBeUndefined();
    expect(askedWindow({ kind: 'maintenance', platforms: 'web', starts_at: 'x' })).toBeUndefined();
    expect(askedWindow({ kind: 'party', platforms: ['web'], starts_at: 'x' })).toBeUndefined();
    expect(askedWindow({ kind: 'maintenance', platforms: ['web'] })).toBeUndefined();
  });
});
