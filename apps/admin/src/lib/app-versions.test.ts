import { AdminAppVersionCreateSchema } from '@1minitman/contracts';
import { describe, expect, test } from 'vitest';
import {
  currentRows,
  historyRows,
  impactText,
  percent,
  platformName,
  previewQuery,
  versionBody,
  versionDraft,
  versionErrors,
  whatMembersSee,
  type AppVersion,
  type VersionDraft,
  type VersionPreview,
} from './app-versions';

const STORE = 'https://play.example.com/store/apps/details?id=test';
const REASON = 'Raise the minimum after the 1.2.1 fix.';

const version = (change: Partial<AppVersion> = {}): AppVersion => ({
  id: '00000000-0000-4000-8000-000000000001',
  platform: 'ios',
  min_supported: '1.2.0',
  latest: '1.3.0',
  store_url: STORE,
  release_notes_key: 'release.1_3_0',
  runtime_version: '1.3.0',
  effective_at: '2026-11-12T10:00:00.000Z',
  download_mb: 48.5,
  min_os_version: '16.0',
  created_by: null,
  created_at: '2026-11-12T09:00:00.000Z',
  is_current: true,
  ...change,
});

const draft = (change: Partial<VersionDraft> = {}): VersionDraft => ({
  ...versionDraft('ios', version()),
  minSupported: '1.2.1',
  latest: '1.3.1',
  reason: REASON,
  ...change,
});

const preview = (change: Partial<VersionPreview> = {}): VersionPreview => ({
  platform: 'ios',
  min_supported: '1.2.1',
  latest: '1.3.1',
  window_days: 30,
  devices: 15150,
  below_min_supported: 2170,
  below_latest: 5060,
  share_below_min_supported: 0.1432,
  share_below_latest: 0.334,
  ...change,
});

describe('rows', () => {
  test('the row in force per platform, and none for a platform without one', () => {
    const ios = version();
    const old = version({ id: '00000000-0000-4000-8000-000000000002', is_current: false });
    expect(currentRows([old, ios])).toEqual({ ios });
    expect(currentRows([])).toEqual({});
  });

  test('history is newest effective first', () => {
    const a = version({ id: 'a', effective_at: '2026-07-01T08:00:00.000Z' });
    const b = version({ id: 'b', effective_at: '2026-11-20T10:00:00.000Z' });
    const c = version({ id: 'c', effective_at: '2026-10-20T09:00:00.000Z' });
    expect(historyRows([a, b, c]).map((row) => row.id)).toEqual(['b', 'c', 'a']);
  });

  test('platforms are named', () => {
    expect(platformName('ios')).toBe('iOS');
    expect(platformName('android')).toBe('Android');
  });
});

describe('whatMembersSee', () => {
  test('required below the minimum, recommended with the snooze days, current from latest', () => {
    expect(whatMembersSee(version(), 3)).toEqual([
      { versions: 'Below 1.2.0', what: 'Required update', why: 'Blocked until they update.' },
      {
        versions: '1.2.0 up to below 1.3.0',
        what: 'Recommended update',
        why: 'Can snooze for 3 days.',
      },
      { versions: '1.3.0 and later', what: 'Up to date', why: 'No message.' },
    ]);
  });

  test('without the snooze key the length is left out (GAP-MOD02-51)', () => {
    expect(whatMembersSee(version(), undefined)[1]?.why).toBe('Can put the update off.');
  });

  test('when the minimum is the latest there is no recommended band', () => {
    const rows = whatMembersSee(version({ latest: '1.2.0' }), 3);
    expect(rows.map((row) => row.what)).toEqual(['Required update', 'Up to date']);
  });
});

describe('impact line (GAP-MOD02-50)', () => {
  test('the devices below the minimum, with the share to one decimal', () => {
    expect(percent(0.1432)).toBe('14.3%');
    expect(impactText(preview())).toBe(
      '2,170 of 15,150 active iOS devices (14.3%) are below 1.2.1. They will see Required update and can’t use the app until they update.',
    );
  });

  test('no devices says so, with the window', () => {
    const none = preview({ devices: 0, share_below_min_supported: null });
    expect(impactText(none)).toBe('No active iOS devices in the last 30 days.');
  });
});

describe('the new-rule form', () => {
  test('starts from the rule in force, so nothing is cleared by omission (GAP-MOD02-52, 53)', () => {
    expect(versionDraft('ios', version())).toEqual({
      platform: 'ios',
      minSupported: '1.2.0',
      latest: '1.3.0',
      storeUrl: STORE,
      releaseNotesKey: 'release.1_3_0',
      runtimeVersion: '1.3.0',
      effectiveAt: '',
      downloadMb: '48.5',
      minOsVersion: '16.0',
      reason: '',
    });
    const bare = version({
      release_notes_key: null,
      runtime_version: null,
      download_mb: null,
      min_os_version: null,
    });
    expect(versionDraft('ios', bare)).toMatchObject({ downloadMb: '', minOsVersion: '' });
    expect(versionDraft('android', undefined)).toMatchObject({
      platform: 'android',
      minSupported: '',
      storeUrl: '',
    });
  });

  test('a complete draft has nothing to fix and its body is what the contract takes', () => {
    expect(versionErrors(draft())).toEqual([]);
    const body = versionBody(draft({ effectiveAt: '2026-11-20T10:00' }));
    expect(body).toMatchObject({
      platform: 'ios',
      min_supported: '1.2.1',
      latest: '1.3.1',
      store_url: STORE,
      release_notes_key: 'release.1_3_0',
      runtime_version: '1.3.0',
      download_mb: 48.5,
      min_os_version: '16.0',
      reason: REASON,
    });
    expect(body.effective_at).toBe(new Date('2026-11-20T10:00').toISOString());
    expect(AdminAppVersionCreateSchema.safeParse(body).success).toBe(true);
  });

  test('empty optional fields are left out of the body', () => {
    const body = versionBody(
      draft({ releaseNotesKey: '', runtimeVersion: ' ', downloadMb: '', minOsVersion: '' }),
    );
    expect(Object.keys(body).sort()).toEqual(
      ['latest', 'min_supported', 'platform', 'reason', 'store_url'].sort(),
    );
    expect(AdminAppVersionCreateSchema.safeParse(body).success).toBe(true);
  });

  test('every field the API would refuse is named, in form order', () => {
    const fields = (change: Partial<VersionDraft>) =>
      versionErrors(draft(change)).map((error) => error.field);
    expect(fields({ minSupported: '1.2' })).toEqual(['min_supported']);
    expect(fields({ latest: 'x' })).toEqual(['latest']);
    expect(versionErrors(draft({ latest: '1.2.0' }))).toEqual([
      { field: 'latest', message: 'admin.versions.error_latest_order' },
    ]);
    expect(fields({ storeUrl: 'not a link' })).toEqual(['store_url']);
    expect(fields({ releaseNotesKey: 'Release Notes' })).toEqual(['release_notes_key']);
    expect(fields({ runtimeVersion: 'x'.repeat(41) })).toEqual(['runtime_version']);
    expect(fields({ effectiveAt: 'soon' })).toEqual(['effective_at']);
    expect(fields({ downloadMb: 'big' })).toEqual(['download_mb']);
    expect(fields({ downloadMb: '0' })).toEqual(['download_mb']);
    expect(fields({ minOsVersion: 'x'.repeat(21) })).toEqual(['min_os_version']);
    expect(fields({ reason: 'shrt' })).toEqual(['reason']);
  });

  test('the preview is asked only for a well-formed, ordered pair', () => {
    expect(previewQuery(draft())).toEqual({
      platform: 'ios',
      min_supported: '1.2.1',
      latest: '1.3.1',
    });
    expect(previewQuery(draft({ latest: '1.3' }))).toBeUndefined();
    expect(previewQuery(draft({ latest: '1.2.0' }))).toBeUndefined();
  });
});
