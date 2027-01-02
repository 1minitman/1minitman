import {
  adminTestDestinationDeleteRoute,
  adminTestDestinationsGetRoute,
  adminTestPushDestinationPutRoute,
  adminTestSmsDestinationPutRoute,
  adminTestSmsDestinationVerifyRoute,
} from '@1minitman/contracts/routes';
import { SenderError, type SmsSender } from '@1minitman/messaging';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { rateLimit, type RateLimits } from '../../../platform/rate-limit/middleware';
import { auditContextFrom } from '../../admin-access';
import { generateOtpCode } from '../../member-identity/domain/otp';
import type { CodeHasher } from '../../member-identity/application/credential-ports';
import {
  maskNumber,
  TEST_SMS_CODE_ATTEMPTS,
  TEST_SMS_CODE_SECONDS,
  type PendingTestCodes,
  type TestDestinationStore,
} from '../infrastructure/test-destinations';

// `/admin/v1/me/test-destinations` (P-1423, TRX-1198; GAP-MOD11-02; coordinator, 1 Jan 2027): the
// calling admin's own push token and SMS number for A25's test sends. Under the test send's own
// permission; only the session's admin is ever read or written. An SMS number is kept only after
// the one-time code sent to it is confirmed; the code's sends count toward `admin.test_send`.

const PERMISSION = 'notifications.templates';
export const TEST_SEND_POLICY = 'admin.test_send';

export interface TestDestinationDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  rateLimits?: RateLimits;
  /** Absent (documents, tests of other modules): every route refuses with 503. */
  store?: TestDestinationStore;
  pending?: PendingTestCodes;
  sms?: SmsSender | null;
  hasher?: CodeHasher;
  /** The code SMS's words (`notifications.admin_test_code.body`, `{code}`), or null unpublished. */
  codeText?: (code: string) => Promise<string | null>;
  generate?: () => string;
  now?: () => Date;
}

const unavailable = (): never => {
  throw new ProblemError('dependency_unavailable');
};

export const mountTestDestinationRoutes = (router: Router, deps: TestDestinationDeps): Router => {
  const { guards } = deps;
  const write = idempotent(deps.idempotency);
  const now = deps.now ?? (() => new Date());
  const generate = deps.generate ?? generateOtpCode;
  const store = () => deps.store ?? unavailable();
  const pending = () => deps.pending ?? unavailable();

  router.on('GET', '/me/test-destinations', guards.requireAdmin(PERMISSION));
  router.on('PUT', '/me/test-destinations/push', guards.requireAdmin(PERMISSION), write);
  router.on(
    'PUT',
    '/me/test-destinations/sms',
    guards.requireAdmin(PERMISSION),
    ...(deps.rateLimits ? [rateLimit(deps.rateLimits, TEST_SEND_POLICY)] : []),
    write,
  );
  router.on(
    'POST',
    '/me/test-destinations/sms/verify',
    guards.requireAdmin(PERMISSION),
    ...(deps.rateLimits ? [rateLimit(deps.rateLimits, TEST_SEND_POLICY)] : []),
    write,
  );
  router.on('DELETE', '/me/test-destinations/:channel', guards.requireAdmin(PERMISSION), write);

  const view = async (adminId: string) => store().view(adminId, await pending().get(adminId));

  router.openapi(adminTestDestinationsGetRoute, async (c) =>
    c.json(await view(currentAdmin(c).adminId), 200),
  );

  router.openapi(adminTestPushDestinationPutRoute, async (c) => {
    const { token, reason } = c.req.valid('json');
    const adminId = currentAdmin(c).adminId;
    await store().set(
      auditContextFrom(c, { permissionKey: PERMISSION, reason }),
      adminId,
      'push',
      token,
    );
    return c.json(await view(adminId), 200);
  });

  router.openapi(adminTestSmsDestinationPutRoute, async (c) => {
    const { number, reason } = c.req.valid('json');
    const adminId = currentAdmin(c).adminId;
    const sms = deps.sms;
    if (!sms || !deps.hasher || !deps.codeText) return unavailable();
    const code = generate();
    const body = await deps.codeText(code);
    // The words are admin-managed (A24); unpublished, nothing is sent.
    if (body === null) return unavailable();
    const expiresAt = new Date(now().getTime() + TEST_SMS_CODE_SECONDS * 1000).toISOString();
    // The pending number first (P-1298: a store that cannot answer is 503, nothing sent).
    await pending().put(adminId, {
      e164: number,
      codeHash: await deps.hasher.hash(code),
      expiresAt,
    });
    const context = auditContextFrom(c, { permissionKey: PERMISSION, reason });
    // P-1394's order: the audit commits, then the vendor call with no transaction open.
    await store().codeSent(context, adminId, number);
    try {
      await sms.send({ to: number, body });
    } catch (error) {
      if (!(error instanceof SenderError)) throw error;
      await pending().drop(adminId);
      await store().codeSendFailed(context, adminId, number);
      throw new ProblemError('provider_error');
    }
    return c.json({ sent_to: maskNumber(number), expires_at: expiresAt }, 202);
  });

  router.openapi(adminTestSmsDestinationVerifyRoute, async (c) => {
    const { code, reason } = c.req.valid('json');
    const adminId = currentAdmin(c).adminId;
    if (!deps.hasher) return unavailable();
    const waiting = await pending().get(adminId);
    if (!waiting || new Date(waiting.expiresAt) <= now()) throw new ProblemError('code_expired');
    // The try is claimed before the code is checked (an atomic count): parallel checks each hold
    // their own number, and past the cap none is checked at all.
    const tries = await pending().claimTry(adminId, waiting);
    if (tries > TEST_SMS_CODE_ATTEMPTS) {
      await pending().drop(adminId);
      throw new ProblemError('code_expired');
    }
    if (!(await deps.hasher.verify(code, waiting.codeHash))) {
      if (tries >= TEST_SMS_CODE_ATTEMPTS) {
        await pending().drop(adminId);
        throw new ProblemError('code_expired');
      }
      throw new ProblemError('code_wrong', { tries_left: TEST_SMS_CODE_ATTEMPTS - tries });
    }
    await pending().drop(adminId);
    await store().set(
      auditContextFrom(c, { permissionKey: PERMISSION, reason }),
      adminId,
      'sms',
      waiting.e164,
    );
    return c.json(await view(adminId), 200);
  });

  router.openapi(adminTestDestinationDeleteRoute, async (c) => {
    const { channel } = c.req.valid('param');
    const { reason } = c.req.valid('json');
    const adminId = currentAdmin(c).adminId;
    if (channel === 'sms') await pending().drop(adminId);
    await store().remove(
      auditContextFrom(c, { permissionKey: PERMISSION, reason }),
      adminId,
      channel,
    );
    return c.json(await view(adminId), 200);
  });

  return router;
};
