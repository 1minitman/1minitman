import {
  AdminAppVersionCreateSchema,
  type AdminAppVersionSchema,
  type AppVersionPreviewSchema,
} from '@1minitman/contracts';
import type { z } from 'zod';
import { compareVersions } from './flags';
import { t, type MessageKey } from './i18n';
import { LIMITS } from './rbac';

// The A31d app versions (MOD-02-ADM-01b): pure helpers for the platform cards, "What members
// see", the history and the new-rule form. Rows are append-only and need no approval; the row in
// force per platform is `is_current` (rule 9). The board's device chart is left out
// (GAP-MOD02-50): the impact line comes from the preview. The store link and the two optional
// fields the board lacks are in the form, filled from the row in force (GAP-MOD02-52, 53).

export type AppVersion = z.infer<typeof AdminAppVersionSchema>;
export type VersionPreview = z.infer<typeof AppVersionPreviewSchema>;
export type AppVersionBody = z.input<typeof AdminAppVersionCreateSchema>;

export const PLATFORMS = ['ios', 'android'] as const;
export type Platform = (typeof PLATFORMS)[number];

const PLATFORM_LABEL: Record<Platform, MessageKey> = {
  ios: 'admin.flags.platform_ios',
  android: 'admin.flags.platform_android',
};
export const platformName = (platform: Platform) => t(PLATFORM_LABEL[platform]);

/** The row in force for each platform, or none yet. */
export const currentRows = (rows: readonly AppVersion[]) => {
  const current: Partial<Record<Platform, AppVersion>> = {};
  for (const row of rows) if (row.is_current) current[row.platform] = row;
  return current;
};

/** Newest `effective_at` first, as the API gives them and the board's history shows them. */
export const historyRows = (rows: readonly AppVersion[]) =>
  [...rows].sort((a, b) => Date.parse(b.effective_at) - Date.parse(a.effective_at));

/**
 * "What members see" for a rule: below the minimum an update is required; from the minimum up
 * to below the latest it is recommended and can be put off for the snooze days
 * (`app.recommended_update_snooze_days`, GAP-MOD02-51) when they are known; the latest is up to
 * date.
 */
export const whatMembersSee = (
  row: Pick<AppVersion, 'min_supported' | 'latest'>,
  snoozeDays: number | undefined,
) => {
  const rows = [
    {
      versions: t('admin.versions.see_below', { version: row.min_supported }),
      what: t('admin.versions.see_required'),
      why: t('admin.versions.see_required_why'),
    },
  ];
  if (compareVersions(row.latest, row.min_supported) > 0) {
    rows.push({
      versions: t('admin.versions.see_between', { min: row.min_supported, latest: row.latest }),
      what: t('admin.versions.see_recommended'),
      why:
        snoozeDays === undefined
          ? t('admin.versions.see_recommended_why')
          : t('admin.versions.see_recommended_snooze', { days: snoozeDays }),
    });
  }
  rows.push({
    versions: t('admin.versions.see_latest', { version: row.latest }),
    what: t('admin.versions.see_current'),
    why: t('admin.versions.see_current_why'),
  });
  return rows;
};

/** A share as the board writes it: one decimal, "14.3%". */
export const percent = (share: number) => `${(share * 100).toFixed(1)}%`;

/** The impact line under the form, from the preview: who would be told to update. */
export const impactText = (preview: VersionPreview) => {
  if (preview.devices === 0 || preview.share_below_min_supported === null) {
    return t('admin.versions.impact_none', {
      platform: platformName(preview.platform),
      days: preview.window_days,
    });
  }
  return t('admin.versions.impact', {
    below: preview.below_min_supported.toLocaleString('en-GB'),
    devices: preview.devices.toLocaleString('en-GB'),
    platform: platformName(preview.platform),
    share: percent(preview.share_below_min_supported),
    version: preview.min_supported,
  });
};

export interface VersionDraft {
  platform: Platform;
  minSupported: string;
  latest: string;
  storeUrl: string;
  releaseNotesKey: string;
  runtimeVersion: string;
  /** `datetime-local` text in the admin's own zone; empty for "now". */
  effectiveAt: string;
  downloadMb: string;
  minOsVersion: string;
  reason: string;
}

/** A new rule starts from the row in force, so nothing it carries is cleared by omission. */
export const versionDraft = (
  platform: Platform,
  current: AppVersion | undefined,
): VersionDraft => ({
  platform,
  minSupported: current?.min_supported ?? '',
  latest: current?.latest ?? '',
  storeUrl: current?.store_url ?? '',
  releaseNotesKey: current?.release_notes_key ?? '',
  runtimeVersion: current?.runtime_version ?? '',
  effectiveAt: '',
  downloadMb:
    current?.download_mb === null || current === undefined ? '' : String(current.download_mb),
  minOsVersion: current?.min_os_version ?? '',
  reason: '',
});

export type VersionField =
  | 'min_supported'
  | 'latest'
  | 'store_url'
  | 'release_notes_key'
  | 'runtime_version'
  | 'effective_at'
  | 'download_mb'
  | 'min_os_version'
  | 'reason';

const shape = AdminAppVersionCreateSchema.shape;
const fits = <K extends keyof typeof shape>(field: K, value: unknown) =>
  shape[field].safeParse(value).success;

/** The download size typed, as a number, or undefined when it is not one. */
const megabytes = (text: string) => {
  const trimmed = text.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return undefined;
  return Number(trimmed);
};

/** What to fix before the rule is saved, in the order of the form. */
export const versionErrors = (draft: VersionDraft) => {
  const errors: { field: VersionField; message: MessageKey }[] = [];
  const min = draft.minSupported.trim();
  const latest = draft.latest.trim();
  if (!fits('min_supported', min)) {
    errors.push({ field: 'min_supported', message: 'admin.flags.error_version' });
  }
  if (!fits('latest', latest)) {
    errors.push({ field: 'latest', message: 'admin.flags.error_version' });
  } else if (fits('min_supported', min) && compareVersions(latest, min) < 0) {
    errors.push({ field: 'latest', message: 'admin.versions.error_latest_order' });
  }
  if (!fits('store_url', draft.storeUrl.trim())) {
    errors.push({ field: 'store_url', message: 'admin.versions.error_store_url' });
  }
  const notes = draft.releaseNotesKey.trim();
  if (notes && !fits('release_notes_key', notes)) {
    errors.push({ field: 'release_notes_key', message: 'admin.versions.error_release_notes' });
  }
  const runtime = draft.runtimeVersion.trim();
  if (runtime && !fits('runtime_version', runtime)) {
    errors.push({ field: 'runtime_version', message: 'admin.versions.error_runtime' });
  }
  if (draft.effectiveAt && Number.isNaN(Date.parse(draft.effectiveAt))) {
    errors.push({ field: 'effective_at', message: 'admin.versions.error_effective' });
  }
  if (draft.downloadMb.trim()) {
    const size = megabytes(draft.downloadMb);
    if (size === undefined || !fits('download_mb', size)) {
      errors.push({ field: 'download_mb', message: 'admin.versions.error_download' });
    }
  }
  const os = draft.minOsVersion.trim();
  if (os && !fits('min_os_version', os)) {
    errors.push({ field: 'min_os_version', message: 'admin.versions.error_min_os' });
  }
  const reason = [...draft.reason.trim()].length;
  if (reason < LIMITS.reason.min || reason > LIMITS.reason.max) {
    errors.push({ field: 'reason', message: 'admin.builder.error_reason' });
  }
  return errors;
};

/** `POST /config/app-versions`: every field the form holds; empty optional ones left out. */
export const versionBody = (draft: VersionDraft): AppVersionBody => {
  const body: AppVersionBody = {
    platform: draft.platform,
    min_supported: draft.minSupported.trim(),
    latest: draft.latest.trim(),
    store_url: draft.storeUrl.trim(),
    reason: draft.reason.trim(),
  };
  if (draft.releaseNotesKey.trim()) body.release_notes_key = draft.releaseNotesKey.trim();
  if (draft.runtimeVersion.trim()) body.runtime_version = draft.runtimeVersion.trim();
  if (draft.effectiveAt) body.effective_at = new Date(draft.effectiveAt).toISOString();
  const size = megabytes(draft.downloadMb);
  if (size !== undefined) body.download_mb = size;
  if (draft.minOsVersion.trim()) body.min_os_version = draft.minOsVersion.trim();
  return body;
};

/** The preview's query, once both versions are well formed; undefined until then. */
export const previewQuery = (draft: Pick<VersionDraft, 'platform' | 'minSupported' | 'latest'>) => {
  const min = draft.minSupported.trim();
  const latest = draft.latest.trim();
  if (!fits('min_supported', min) || !fits('latest', latest)) return undefined;
  if (compareVersions(latest, min) < 0) return undefined;
  return { platform: draft.platform, min_supported: min, latest };
};
