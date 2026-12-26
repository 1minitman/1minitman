import {
  ADMIN_CONFIG_CHANGED,
  ADMIN_NOTICE_LINKS,
  type AdminConfigChangedData,
} from '@1minitman/contracts';
import { translate } from '@1minitman/i18n';
import type { ApprovalExecutor } from '../../admin-access';
import type { AdminEventInput } from '../../../platform/realtime';
import { notifySuperAdmins } from './admin-sql';

// The super admins hear of every approved config change (plan §4.2, GAP-MOD02-34, decided in
// GAP-MOD02-37): a bell row in the change's own transaction, then `config.changed` on their admin
// stream once it has committed. In every environment. Maintenance windows are not config here.

export type ConfigKind = AdminConfigChangedData['kind'];

/** Sends one event to one admin's live tabs (`AdminStreamHub.publishToAdmin`). */
export type ConfigNews = (adminId: string, event: AdminEventInput) => Promise<void>;

/**
 * The console page of each kind: a flag by key; remote config, rate limits and vendors have no
 * page per key, so their list (P-1105: `/platform/vendors/<key>` and the like had no route).
 */
const LINKS: Record<ConfigKind, (key: string) => string> = {
  flag: ADMIN_NOTICE_LINKS.flag,
  remote_config: ADMIN_NOTICE_LINKS.remoteConfig,
  rate_limit: ADMIN_NOTICE_LINKS.rateLimits,
  vendor: ADMIN_NOTICE_LINKS.vendors,
  country: ADMIN_NOTICE_LINKS.markets,
  city: ADMIN_NOTICE_LINKS.markets,
};

/** The bell title: "Config change approved: {target}", the target being the kind and key. */
export const changedTitle = (kind: ConfigKind, key: string): string =>
  (translate('en', 'admin.config.notification.changed') as string).replace(
    '{target}',
    `${kind} ${key}`,
  );

/** The config.changed event for one admin. */
export const configChangedEvent = (data: AdminConfigChangedData): AdminEventInput => ({
  type: ADMIN_CONFIG_CHANGED,
  data,
  permission: null,
});

/** The changed row's key: the approval's target, or the id a create made. */
const keyOf = (targetId: string | null, after: Record<string, unknown> | null): string => {
  if (targetId) return targetId;
  const made = after?.id ?? after?.key ?? after?.iso2;
  return made === undefined || made === null ? '' : String(made as string | number);
};

/**
 * `executor` with the news added: after its change, the bell rows (`type` = the action), and
 * after commit, `config.changed` to the same admins, after any `afterCommit` it has of its own.
 * A failed send is swallowed: the change stands and the bell row is there.
 */
export const withConfigNews = <Change extends Record<string, unknown>>(
  executor: ApprovalExecutor<Change>,
  kind: ConfigKind,
  news?: ConfigNews,
  title: (key: string) => string = (key) => changedTitle(kind, key),
): ApprovalExecutor<Change> => ({
  ...executor,
  async execute(tx, input) {
    const done = await executor.execute(tx, input);
    const key = keyOf(input.targetId, done.after);
    const superAdmins = await notifySuperAdmins(tx, {
      type: executor.action,
      title: title(key),
      body: null,
      link: LINKS[kind](key),
      dedupeKey: `${executor.action}:${key}`,
    });
    const own = done.afterCommit;
    return {
      ...done,
      afterCommit: async () => {
        await Promise.allSettled([
          own?.(),
          ...superAdmins.map((adminId) =>
            news?.(adminId, configChangedEvent({ kind, key, action: executor.action })),
          ),
        ]);
      },
    };
  },
});
