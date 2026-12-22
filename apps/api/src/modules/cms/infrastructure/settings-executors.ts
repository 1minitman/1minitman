import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { ApprovalExecutor, ApprovalRegistry } from '../../admin-access';
import { contentIssue, fieldErrorsOf } from '../domain/content';
import { checkSetting, needsApproval } from '../domain/settings';
import { queuePublishRun } from './publish-queue';

/*
 * The site settings that change through a second admin (MOD-15-API-04, P-0579; TRX-364; plan §4.3
 * rule 14): `maintenance` and `emergency_numbers`, in every environment. The approval's target is
 * the table and key, as the production trigger `enforce_config_approval` looks it up: the executor
 * writes the approval id into the row, which the trigger accepts once for `site_settings.manage`.
 */

type Row = Record<string, unknown>;
type SettingChange = Record<string, unknown> & { value: unknown };

const lockSetting = async (tx: Tx, key: string | null): Promise<Row | undefined> =>
  key === null
    ? undefined
    : (
        (await tx.execute(sql`
        SELECT key, value, version FROM site_settings WHERE key = ${key} FOR UPDATE`)) as unknown as Row[]
      )[0];

export const settingsUpdateExecutor: ApprovalExecutor<SettingChange> = {
  action: 'cms.settings.update',
  permissionKey: 'site_settings.manage',
  targetType: 'site_settings',
  parse: (change) => {
    const value = (change as { value?: unknown } | null)?.value;
    return value === undefined ? null : { value };
  },
  async current(tx, key) {
    const row = await lockSetting(tx, key);
    return row ? { value: row.value } : null;
  },
  // One request per key at a time is the route's (the engine runs this again on approval, when
  // the request being approved is itself pending).
  async check(_tx, key, change) {
    if (key === null || !needsApproval(key)) {
      return {
        code: 'validation',
        details: {
          errors: fieldErrorsOf([contentIssue('key', 'no_approval', 'This key changes directly')]),
        },
      };
    }
    const checked = checkSetting(key, change.value);
    if (!checked.ok)
      return { code: 'validation', details: { errors: fieldErrorsOf(checked.errors) } };
    return null;
  },
  async execute(tx, { approvalId, targetId, change, requestedBy }) {
    const before = await lockSetting(tx, targetId);
    const checked = checkSetting(String(targetId), change.value);
    if (!checked.ok) throw new Error('the approved value no longer fits its schema');
    await tx.execute(sql`
      UPDATE site_settings SET value = ${JSON.stringify(checked.value)}::jsonb, version = version + 1,
             approval_id = ${approvalId}::uuid, updated_by = ${requestedBy}::uuid
       WHERE key = ${targetId}`);
    // P-0853 (TRX-627): an approved setting is applied here, so its rebuild is queued here.
    await queuePublishRun(tx, {
      entityType: 'site_settings',
      entityId: String(targetId),
      version: Number(before?.version ?? 0) + 1,
      trigger: 'settings',
      startedBy: requestedBy,
    });
    return { before: { value: before?.value ?? null }, after: { value: checked.value }, plain: [] };
  },
};

export const registerCmsExecutors = (registry: ApprovalRegistry): void => {
  registry.register(settingsUpdateExecutor);
};
