import { z } from '@hono/zod-openapi';

/*
 * A36 Retention and Biometrics (MOD-16-API-05c; MOD-16 plan §3.3, §4.1, rule 25; [ADM A36];
 * TRX-482; GAP-MOD16-56, GAP-MOD16-57; coordinator rulings of 20 Dec 2026). Counts and dates only:
 * never a template, a vendor reference, a video, a member or a row.
 */

const At = z.iso.datetime();

/** One run of a job, as the queue (`pgboss.job`) has it. */
export const RetentionRunSchema = z
  .object({ state: z.string(), created_on: At, completed_on: At.nullable() })
  .strict()
  .openapi('RetentionRun');

export const RetentionJobSchema = z
  .object({
    name: z.string(),
    schedule: z.string().nullable(),
    cron: z.string().nullable(),
    next_run: At.nullable().openapi({
      description:
        'From the cron when it is a simple daily, hourly or every-n-minutes one; else null.',
    }),
    last_run: RetentionRunSchema.nullable(),
    failures_7d: z.number().int().nonnegative().nullable(),
    rows_affected: z
      .number()
      .int()
      .nonnegative()
      .nullable()
      .openapi({
        description:
          'The rows the last run affected for this rule, from the count the job stores with its ' +
          'completed run (P-1333, GAP-MOD16-56). Null when the last run did not complete or did ' +
          'not count this rule (a job that skipped its purge, or a count it cannot split per ' +
          'rule; P-1336). `holds.review` deletes nothing and never counts.',
      }),
  })
  .strict()
  .openapi('RetentionJob');

export const RetentionRuleSchema = z
  .object({
    id: z.string(),
    data: z.string(),
    kept_for: z.string(),
    then: z.string(),
    source: z.string(),
    jobs: z.array(RetentionJobSchema),
  })
  .strict()
  .openapi('RetentionRule');

export const RetentionCheckSchema = z
  .object({
    id: z.string(),
    description: z.string(),
    threshold_source: z.string(),
    count: z.number().int().nonnegative(),
    result: z.enum(['pass', 'fail']).openapi({ description: '`pass` when the count is 0.' }),
  })
  .strict()
  .openapi('RetentionCheck');

export const AdminPrivacyRetentionSchema = z
  .object({
    runs_available: z.boolean().openapi({
      description:
        'False when the job queue cannot be read (no worker yet, or no grant): runs are then null.',
    }),
    rules: z.array(RetentionRuleSchema),
    checks: z.array(RetentionCheckSchema).openapi({
      description:
        'The four compliance checks, our proposal pending the specification (GAP-MOD16-57).',
    }),
  })
  .strict()
  .openapi('AdminPrivacyRetention');

export const AdminPrivacyBiometricsSchema = z
  .object({
    templates: z
      .object({
        active: z.number().int().nonnegative(),
        deleted: z.number().int().nonnegative(),
        retained_for_ban: z.number().int().nonnegative(),
      })
      .strict(),
    withdrawals_30d: z
      .object({
        total: z.number().int().nonnegative(),
        completed: z.number().int().nonnegative().openapi({
          description: 'Of those members, how many have no template left at the vendor.',
        }),
      })
      .strict(),
    sessions_awaiting_video_deletion: z.number().int().nonnegative(),
    ndpc_registration: z
      .object({
        reference: z.string().nullable(),
        filed_at: z.string().nullable(),
        tier: z.string().nullable(),
      })
      .strict()
      .nullable()
      .openapi({ description: '`privacy.ndpc_registration`; null until filed.' }),
  })
  .strict()
  .openapi('AdminPrivacyBiometrics');
