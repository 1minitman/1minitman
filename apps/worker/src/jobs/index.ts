import { backupSettingsFromProcess } from '../backups/settings';
import type { JobDefinition } from '../platform/job';
import { adminBreakGlassExpire } from './admin-break-glass-expire';
import { approvalsExpire } from './approvals-expire';
import { auditVerifyChain } from './audit-verify-chain';
import { authDeviceChallengesExpire } from './auth-device-challenges-expire';
import { authOnboardingPurge } from './auth-onboarding-purge';
import { createBackupsDump } from './backups-dump';
import { createExportsAdminBuild } from './exports-admin-build';
import { createExportsAdminPurge } from './exports-admin-purge';
import { createI18nPublishCheck, snapshotSourceFromProcess } from './i18n-publish';
import { exportStorageFromProcess } from '../exports/settings';
import { placeholderProvidersFromProcess } from '../media/placeholders';
import { mediaStorageFromProcess } from '../media/settings';
import { createMediaProcess } from './media-process';
import { createMediaTranscribe } from './media-transcribe';
import { createRetentionPurge } from './retention-purge';
import { mediaRetentionPart } from '../media/purge';
import { placeholderTranscriber } from '../media/transcriber';
import { deliverySettingsFromProcess } from '../notifications/settings';
import { createNotificationsDeliver } from './notifications-deliver';
import { partitionsEnsure } from './partitions-ensure';
import { partitionsRetain } from './partitions-retain';
import { createVendorHealth } from './vendor-health';

export { pendingJobs } from './pending';

/**
 * The job registry. To add a job: create a file next to this one with defineJob(), add it to
 * this list and remove its name from `./pending.ts`. The schedule and the on/off switch live in
 * `worker_jobs` (A31), not here. Nothing else changes (the runner is closed to modification).
 */
export const jobs: JobDefinition[] = [
  // MOD-04-WRK-01: PLACEHOLDER providers (GAP-MOD04-15) until the owner chooses them (GAP-MOD04-04).
  createMediaProcess({
    storage: mediaStorageFromProcess,
    providers: placeholderProvidersFromProcess,
  }) as JobDefinition,
  partitionsEnsure,
  partitionsRetain,
  // Settings are read when the job runs, so a worker without them still starts.
  createBackupsDump({
    settings: backupSettingsFromProcess,
    appEnv: process.env.APP_ENV ?? 'local',
  }),
  auditVerifyChain,
  approvalsExpire,
  // Member auth (MOD-03-WRK-01).
  authDeviceChallengesExpire,
  authOnboardingPurge,
  // Console exports (MOD-01-WRK-02): settings read when each job runs.
  createExportsAdminBuild({ storage: exportStorageFromProcess }),
  createExportsAdminPurge({
    storage: exportStorageFromProcess,
    appEnv: process.env.APP_ENV ?? 'local',
  }),
  // Break-glass closes when its grant ends (MOD-01-API-09 (c), TRX-123).
  adminBreakGlassExpire,
  // Outbox e-mail (MOD-11-WRK-01a, TRX-149): settings read when each run starts.
  createNotificationsDeliver({ settings: deliverySettingsFromProcess }),
  // MOD-02-WRK-01 (TRX-153): vendor probes and the OTP failover; the snapshot integrity check,
  // whose bucket or directory is read when each run starts.
  createVendorHealth({ fetcher: fetch }),
  createI18nPublishCheck({ source: snapshotSourceFromProcess }),
  // MOD-04-WRK-02 (TRX-207): voice-prompt transcripts behind the PLACEHOLDER transcriber
  // (GAP-MOD04-14), and retention.purge as a list of parts (MOD-16-WRK-03 adds the rest).
  createMediaTranscribe({
    storage: mediaStorageFromProcess,
    transcriber: placeholderTranscriber(process.env.APP_ENV ?? 'local'),
    appEnv: process.env.APP_ENV ?? 'local',
  }),
  createRetentionPurge([
    mediaRetentionPart({
      storage: mediaStorageFromProcess,
      appEnv: process.env.APP_ENV ?? 'local',
    }),
  ]),
];
