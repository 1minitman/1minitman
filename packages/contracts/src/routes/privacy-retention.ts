import { createRoute } from '@hono/zod-openapi';
import {
  AdminPrivacyBiometricsSchema,
  AdminPrivacyRetentionSchema,
} from '../schemas/privacy-retention';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// A36 Retention and Biometrics (MOD-16-API-05c; plan §4.1, rule 25; TRX-482). Reads under
// `privacy.requests` (global, step-up); not audited.

const json = <T>(schema: T) => ({ 'application/json': { schema } });
const admin = {
  tags: ['Admin privacy'],
  security: ADMIN_SESSION_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  [ADMIN_PERMISSION_EXTENSION]: 'privacy.requests',
};
const PROBLEMS = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
  'reauth_required',
  'dependency_unavailable',
] as const;

export const adminPrivacyRetentionRoute = createRoute({
  ...admin,
  method: 'get',
  path: '/privacy/retention',
  summary: 'A36 Retention',
  description:
    'The retention registry (1MM-DB-06 §5), each rule with its jobs: schedule, next run, last run ' +
    'and failures in 7 days from the job queue (`runs_available` false when it cannot be read); ' +
    'rows affected are not recorded yet (GAP-MOD16-56). Then the four compliance checks, each a ' +
    'count where 0 is a pass, with its threshold’s source (our proposal, GAP-MOD16-57). Not audited.',
  responses: {
    ...problemResponses(...PROBLEMS),
    200: {
      description: 'The registry, runs and checks.',
      content: json(AdminPrivacyRetentionSchema),
    },
  },
});

export const adminPrivacyBiometricsRoute = createRoute({
  ...admin,
  method: 'get',
  path: '/privacy/biometrics',
  summary: 'A36 Biometrics',
  description:
    'Rule 25: counts only, never a template, a vendor reference or a video. Templates active, ' +
    'deleted and kept for a ban; biometric consent withdrawals in 30 days and how many have no ' +
    'template left at the vendor; liveness sessions awaiting video deletion; the NDPC ' +
    'registration (`privacy.ndpc_registration`), null until filed. Not audited.',
  responses: {
    ...problemResponses(...PROBLEMS),
    200: { description: 'The counts.', content: json(AdminPrivacyBiometricsSchema) },
  },
});
