import { z } from '@hono/zod-openapi';

// Onboarding steps and completion (MOD-03-API-03b; MOD-03 plan §4.1, TRX-067, TRX-159). One
// request saves one step; `step` names it. Values match the database enums.

export const GenderSchema = z.enum(['man', 'woman']).openapi('Gender');
export const InterestSchema = z.enum(['men', 'women', 'both']).openapi('Interest');
export const IntentionSchema = z
  .enum(['long_term', 'long_open_short', 'short_term', 'friends', 'figuring_out'])
  .openapi('Intention');

const NamePart = z.string().min(1).max(40);

export const OnboardingStepRequestSchema = z
  .discriminatedUnion('step', [
    z.object({
      step: z.literal('name'),
      first_name: NamePart.openapi({ description: 'E3. Never shown to other members.' }),
      last_name: NamePart.nullable().optional(),
    }),
    z.object({
      step: z.literal('password'),
      password: z.string().min(1).max(1024).openapi({
        description: 'E5, e-mail path only. Minimum `auth.password_min_length`; breach-checked.',
      }),
    }),
    z.object({
      step: z.literal('birth_date'),
      birth_date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .openapi({
          description:
            'C1, sent after the confirm sheet. Locked once saved. Under 18 on the day (UTC): the ' +
            'account is deleted, the device blocked for 30 days, and 403 `age_gate_blocked`.',
          example: '1998-04-21',
        }),
    }),
    z.object({ step: z.literal('gender'), gender: GenderSchema }),
    z.object({ step: z.literal('interested_in'), interested_in: InterestSchema }),
    z.object({
      step: z.literal('intention'),
      intention: IntentionSchema.openapi({
        description:
          'C4. Creates the profile; the nickname defaults to the first name cut to 20 ' +
          'characters. When that cannot be a nickname, 422 on `nickname`: set one on E4, then ' +
          'send C4 again (GAP-MOD03-53).',
      }),
    }),
  ])
  .openapi('OnboardingStepRequest');

export const OnboardingStepResponseSchema = z
  .object({
    onboarding_step: z
      .number()
      .int()
      .min(1)
      .max(10)
      .openapi({ description: 'The screen to show next.' }),
  })
  .openapi('OnboardingStepResponse');

export const OnboardingCompleteResponseSchema = z
  .object({ status: z.literal('active') })
  .openapi('OnboardingCompleteResponse');
