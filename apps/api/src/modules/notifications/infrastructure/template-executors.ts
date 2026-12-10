import { NOTIFICATION_CHANNELS } from '@1minitman/contracts';
import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { ApprovalExecutor, ApprovalRegistry } from '../../admin-access';
import { templateProblem } from '../domain/templates';

// A change of a template's required channels needs a second admin ([ADM A25]; GAP-MOD11-17,
// decided by the coordinator 9 Dec 2026): a required channel is sent whatever the member's
// switch (rule 5). Registered with the MOD-01 engine: the request writes
// `template.required_channels.update.request`, the approval the verb. Rule 5 is checked when
// asked and again on the locked row when approved, so a channel removed in between refuses it.

export const REQUIRED_CHANNELS_ACTION = 'template.required_channels.update';

const change = z
  .object({
    required_channels: z
      .array(z.enum(NOTIFICATION_CHANNELS))
      .max(NOTIFICATION_CHANNELS.length)
      .refine((list) => new Set(list).size === list.length),
  })
  .strict();
type RequiredChannelsChange = z.infer<typeof change>;

const lock = async (tx: Tx, code: string | null) =>
  code === null
    ? undefined
    : (
        (await tx.execute(sql`
          SELECT category_key, channels::text[] AS channels,
                 required_channels::text[] AS required_channels, bypass_quiet_hours, version
            FROM notification_templates WHERE code = ${code} FOR UPDATE`)) as unknown as {
          category_key: string;
          channels: string[];
          required_channels: string[];
          bypass_quiet_hours: boolean;
          version: number;
        }[]
      )[0];

export const requiredChannelsExecutor: ApprovalExecutor<RequiredChannelsChange> = {
  action: REQUIRED_CHANNELS_ACTION,
  permissionKey: 'notifications.templates',
  targetType: 'notification_templates',
  parse: (value) => change.safeParse(value).data ?? null,
  async current(tx, code) {
    const row = await lock(tx, code);
    return row ? { required_channels: row.required_channels } : null;
  },
  async check(tx, code, { required_channels }) {
    const row = await lock(tx, code);
    if (!row) return null;
    const problem = templateProblem({ ...row, required_channels });
    return problem
      ? {
          code: 'validation',
          details: {
            errors: [{ path: problem.path, code: 'invalid_format', message: problem.message }],
          },
        }
      : null;
  },
  async execute(tx, { targetId, change: { required_channels } }) {
    const before = await lock(tx, targetId);
    await tx.execute(sql`
      UPDATE notification_templates
         SET required_channels = ${`{${required_channels.join(',')}}`}::notif_channel_t[],
             version = version + 1
       WHERE code = ${targetId}`);
    return {
      before: { required_channels: before?.required_channels, version: before?.version },
      after: { required_channels, version: Number(before?.version ?? 0) + 1 },
      plain: ['required_channels', 'version'],
    };
  },
};

/** Registers the template executor with the MOD-01 engine; called once at start-up. */
export const registerTemplateExecutors = (registry: ApprovalRegistry): void => {
  registry.register(requiredChannelsExecutor);
};
