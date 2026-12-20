import { z } from '@hono/zod-openapi';

// The run parameters `waitlist.notify_launch` takes (MOD-15-API-08b, P-0645; TRX-181), filed only
// by the executor of its approval. Kept apart from admin-waitlist.ts so admin.ts can list it in
// `JOB_RUN_PARAMS` without an import cycle.

export const WAITLIST_NOTIFY_LAUNCH_JOB = 'waitlist.notify_launch';

export const WaitlistNotifyLaunchParamsSchema = z
  .object({ city_id: z.number().int().positive(), approval_id: z.uuid() })
  .strict();
