import { describe, expect, test, spyOn } from 'bun:test';
import { createMemberGuards, type MemberAuthPorts } from '../../platform/auth';
import { ProblemError } from '../../platform/errors';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import type {
  LivenessSessionRow,
  LivenessStore,
  LivenessTx,
  LivenessVendor,
} from './application/liveness-ports';
import { createLivenessStep, livenessAttempts } from './application/liveness-step';
import { mountLivenessRoutes } from './http/liveness-routes';
import { placeholderLivenessVendor } from './infrastructure/liveness-vendor';

// MOD-06-API-04 (P-0414): the face check without a database. Rules 7 (consent), 8 (three tries,
// then manual review), 9 (the result fetched server to server), 19 (no template or video in a
// response). The PostgreSQL side is liveness-step.integration.test.ts.

const MEMBER = '0190a000-0000-7000-8000-000000000414';
const APP = '0190a000-0000-7000-8000-0000000004f1';
// The application view in the contract's whole shape (the response gate, GAP-MOD19-11, checks the
// body the route sends).
const VIEW = {
  id: APP,
  status: 'draft',
  steps_done: ['face_check'],
  current_step: 'about',
  trigger_surface: null,
  fix_step: null,
  submitted_at: null,
  sla_due_at: null,
};

const problemOf = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    if (error instanceof ProblemError) return error;
    throw error;
  }
  throw new Error('expected a problem');
};

interface Options {
  consent?: boolean;
  photo?: boolean;
  used?: number;
  max?: unknown;
  vendorResult?: 'pass' | 'fail' | 'review' | 'pending';
  application?: boolean;
  /** P-1362: what the vendor's indexFace answers (absent: the vendor has no face step). */
  face?: { faceId: string | null };
  /** P-1362: how the FaceId is sealed: `ok` (default), `throws`, or `none` (no field key). */
  seal?: 'ok' | 'throws' | 'none';
  /** P-1362: whether the claim is had (default true). */
  claim?: boolean;
  /** P-1362: the vendor's discardFace (default ok); `none`: the vendor has none. */
  discard?: 'ok' | 'throws' | 'none';
  /** P-1362: the orphan record (default ok). */
  orphan?: 'ok' | 'throws';
  /** P-1362: the recording transaction fails at recordFace. */
  recordThrows?: boolean;
  /** P-1362: runs right after the vendor indexes (another request completing the session). */
  afterIndex?: () => void;
}

const harness = (options: Options = {}) => {
  const calls: string[] = [];
  const sessions: LivenessSessionRow[] = [];
  let used = options.used ?? 0;
  const tx: LivenessTx = {
    tx: {} as never,
    biometricConsent: () => Promise.resolve(options.consent ?? true),
    triesUsed: () => Promise.resolve(used),
    insertSession: (input) => {
      calls.push(`insert ${input.vendorSessionId} ${input.attemptNo} ${input.applicationId}`);
      used += 1;
      sessions.push({
        id: `row-${input.attemptNo}`,
        vendor: input.vendor,
        vendorSessionId: input.vendorSessionId,
        attemptNo: input.attemptNo,
        status: 'pending',
        sentToManualReview: false,
      });
      return Promise.resolve();
    },
    session: (id) => Promise.resolve(sessions.find((s) => s.vendorSessionId === id) ?? null),
    latestSession: () => Promise.resolve(sessions.at(-1) ?? null),
    complete: (id, status) => {
      calls.push(`complete ${id} ${status}`);
      const s = sessions.find((x) => x.id === id);
      if (s) s.status = status;
      return Promise.resolve();
    },
    sendToManualReview: (id) => {
      calls.push(`manual ${id}`);
      const s = sessions.find((x) => x.id === id);
      if (s) s.sentToManualReview = true;
      return Promise.resolve();
    },
    recordFace: (id, sealed) => {
      if (options.recordThrows) return Promise.reject(new Error('connection lost'));
      calls.push(`face ${id} ${new TextDecoder().decode(sealed)}`);
      return Promise.resolve();
    },
    claimFace: (id) => (calls.push(`claim ${id}`), Promise.resolve(options.claim ?? true)),
    recordFaceOrphan: (id, faceId) =>
      options.orphan === 'throws'
        ? Promise.reject(new Error('database down'))
        : (calls.push(`orphan ${id} ${faceId}`), Promise.resolve()),
    recordFaceFailed: (id) => (calls.push(`face failed ${id}`), Promise.resolve()),
    record: (input) => (
      calls.push(`record ${input.kind} ${input.result} ${input.attemptNo} ${input.score}`),
      Promise.resolve()
    ),
    config: (key) =>
      Promise.resolve(key === 'badge.liveness_attempts' ? (options.max ?? 3) : undefined),
  };
  const store: LivenessStore = { inTransaction: (_m, run) => run(tx) };
  let n = 0;
  const vendor: LivenessVendor = {
    name: 'fake',
    createSession: () => {
      n += 1;
      calls.push(`vendor create ${n}`);
      return Promise.resolve({ vendorSessionId: `v-${n}`, client: { token: 'short-lived' } });
    },
    fetchResult: ({ vendorSessionId }) => {
      calls.push(`vendor fetch ${vendorSessionId}`);
      return Promise.resolve({
        result: options.vendorResult ?? 'pass',
        confidence: 0.97,
        ...(options.face
          ? {
              indexFace: () => {
                calls.push('vendor index');
                options.afterIndex?.();
                return Promise.resolve(options.face!.faceId);
              },
            }
          : {}),
      });
    },
    ...(options.discard === 'none'
      ? {}
      : {
          discardFace: (faceId: string) => {
            calls.push(`vendor discard ${faceId}`);
            return options.discard === 'throws'
              ? Promise.reject(new Error('vendor down'))
              : Promise.resolve();
          },
        }),
  };
  const logged: { message: string; fields: unknown }[] = [];
  const step = createLivenessStep({
    store,
    vendor,
    tracking: {
      ensureDraft: () =>
        Promise.resolve(options.application === false ? null : { id: APP, created: false }),
      markStepDone: (_tx, _m, s) => (calls.push(`step ${s}`), Promise.resolve()),
      readApplicationView: () => Promise.resolve(options.application === false ? null : VIEW),
      mainPhotoAccepted: () => Promise.resolve(options.photo ?? true),
    },
    ...(options.seal === 'none'
      ? {}
      : {
          sealFace: (sessionId: string, faceId: string) =>
            options.seal === 'throws'
              ? Promise.reject(new Error('kms down'))
              : Promise.resolve(new TextEncoder().encode(`sealed:${sessionId}:${faceId}`)),
        }),
    logger: { error: (message, fields) => void logged.push({ message, fields }) },
  });
  return { step, calls, sessions, logged, setUsed: (value: number) => (used = value) };
};

describe('domain', () => {
  test('badge.liveness_attempts: whole numbers of at least 1, never above the CHECK’s 3', () => {
    expect(livenessAttempts(2)).toBe(2);
    expect(livenessAttempts(5)).toBe(3);
    for (const bad of [0, -1, 1.5, '3', null, undefined]) expect(livenessAttempts(bad)).toBe(3);
  });
});

describe('session (B5 start)', () => {
  test('opens a vendor session, records the try and returns the client credentials and tries left', async () => {
    const { step, calls } = harness();
    expect(await step.startSession(MEMBER, { badgeContext: { trigger_surface: 'like' } })).toEqual({
      session_id: 'v-1',
      client: { token: 'short-lived' },
      tries_left: 2,
    });
    expect(calls).toEqual(['vendor create 1', `insert v-1 1 ${APP}`]);
  });

  test('refusals before the vendor is asked: consent (rule 7), main photo, no try left (rule 8)', async () => {
    for (const [options, code] of [
      [{ consent: false }, 'consent_missing'],
      [{ photo: false }, 'main_photo_required'],
      [{ used: 3 }, 'locked'],
      [{ used: 2, max: 2 }, 'locked'],
    ] as const) {
      const { step, calls } = harness(options);
      expect((await problemOf(step.startSession(MEMBER, {}))).code).toBe(code);
      expect(calls).toEqual([]);
    }
  });
});

describe('result (B5 end)', () => {
  test('a pass is fetched from the vendor, recorded and marks face_check; repeating answers the same', async () => {
    const { step, calls } = harness();
    await step.startSession(MEMBER, {});
    calls.length = 0;
    expect(await step.result(MEMBER, { sessionId: 'v-1' })).toEqual({
      result: 'pass',
      tries_left: 2,
      application: VIEW,
    });
    expect(calls).toEqual([
      'vendor fetch v-1',
      'complete row-1 pass',
      'record liveness pass 1 0.97',
      'step face_check',
    ]);
    calls.length = 0;
    expect((await step.result(MEMBER, { sessionId: 'v-1' })).result).toBe('pass');
    expect(calls).toEqual([]);
  });

  test('a fail does not mark the step; another member’s or an unknown session is not_found before the vendor', async () => {
    const failed = harness({ vendorResult: 'fail' });
    await failed.step.startSession(MEMBER, {});
    expect(await failed.step.result(MEMBER, { sessionId: 'v-1' })).toMatchObject({
      result: 'fail',
      tries_left: 2,
    });
    expect(failed.calls.some((c) => c.startsWith('step'))).toBe(false);
    const { step, calls } = harness();
    expect((await problemOf(step.result(MEMBER, { sessionId: 'v-9' }))).code).toBe('not_found');
    expect(calls).toEqual([]);
  });

  test('still pending at the vendor: retryable 409 with cause vendor_pending, nothing recorded', async () => {
    const { step, calls } = harness({ vendorResult: 'pending' });
    await step.startSession(MEMBER, {});
    calls.length = 0;
    const problem = await problemOf(step.result(MEMBER, { sessionId: 'v-1' }));
    expect(problem.code).toBe('illegal_state');
    expect(problem.details.cause).toBe('vendor_pending');
    expect(calls).toEqual(['vendor fetch v-1']);
  });

  test('manual review only after the last try (rule 8), once, then review with no tries left', async () => {
    const early = harness();
    await early.step.startSession(MEMBER, {});
    expect((await problemOf(early.step.result(MEMBER, { manualReview: true }))).code).toBe(
      'illegal_state',
    );
    const { step, calls, setUsed } = harness({ vendorResult: 'fail' });
    await step.startSession(MEMBER, {});
    setUsed(3);
    calls.length = 0;
    expect(await step.result(MEMBER, { manualReview: true })).toEqual({
      result: 'review',
      tries_left: 0,
      application: VIEW,
    });
    expect(calls).toEqual(['manual row-1', 'record manual_review pending 1 null']);
    calls.length = 0;
    await step.result(MEMBER, { manualReview: true });
    expect(calls).toEqual([]);
    expect(
      (await problemOf(harness({ used: 3 }).step.result(MEMBER, { manualReview: true }))).code,
    ).toBe('illegal_state');
  });

  test('outside an application the result carries a null application', async () => {
    const { step } = harness({ application: false });
    await step.startSession(MEMBER, {});
    expect((await step.result(MEMBER, { sessionId: 'v-1' })).application).toBeNull();
  });
});

describe('placeholder vendor (GAP-MOD06-19)', () => {
  test('outside production it opens sessions and passes; in production it refuses with 503', async () => {
    const local = placeholderLivenessVendor('staging');
    const opened = await local.createSession({ memberId: MEMBER });
    expect(opened.client).toEqual({ vendor: 'placeholder' });
    expect(await local.fetchResult({ vendorSessionId: opened.vendorSessionId })).toEqual({
      result: 'pass',
      confidence: null,
    });
    const prod = placeholderLivenessVendor('production');
    expect((await problemOf(prod.createSession({ memberId: MEMBER }))).code).toBe(
      'dependency_unavailable',
    );
    expect((await problemOf(prod.fetchResult({ vendorSessionId: 'x' }))).code).toBe(
      'dependency_unavailable',
    );
  });
});

describe('routes', () => {
  const ports: MemberAuthPorts = {
    tokens: {
      verify: (token) =>
        Promise.resolve(
          token === 'good' ? { memberId: MEMBER, sessionId: APP, clientKind: 'app' } : null,
        ),
    },
    denyList: { isDenied: () => Promise.resolve(false) },
    recentAuth: { isRecent: () => Promise.resolve(false) },
    accountStatus: { statusOf: () => Promise.resolve('active') },
  };
  const appWith = (
    liveness?: ReturnType<typeof harness>['step'],
    logger = createLogger('error'),
  ) => {
    const app = createRouter();
    app.use('*', requestContext(logger));
    app.onError(errorHandler);
    app.notFound(notFoundHandler);
    const v1 = createRouter().basePath('/v1') as Router;
    mountLivenessRoutes(v1, {
      guards: createMemberGuards(ports),
      ...(liveness ? { liveness } : {}),
    });
    app.route('/', v1);
    return app;
  };
  const post = (app: ReturnType<typeof appWith>, path: string, body?: unknown, token = 'good') =>
    app.request(`/v1/verification/liveness/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  test('session then result; manual review; no template or video in any answer (rule 19)', async () => {
    const app = appWith(harness().step);
    const opened = await post(app, 'session', { badge_context: { trigger_surface: 'like' } });
    expect(opened.status).toBe(200);
    const body = (await opened.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['client', 'session_id', 'tries_left']);
    const result = await post(app, 'result', { session_id: body.session_id });
    expect(result.status).toBe(200);
    const text = await result.text();
    expect(text).not.toMatch(/template|video/i);
    expect((await post(app, 'result', { manual_review: true })).status).toBe(409);
  });

  test('MOD-06 rule 24: a log scan at debug level over the face check finds no vendor token or face score', async () => {
    const lines: string[] = [];
    const capture = (...args: unknown[]) => {
      lines.push(
        args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '),
      );
    };
    const out = spyOn(console, 'log').mockImplementation(capture);
    const err = spyOn(console, 'error').mockImplementation(capture);
    try {
      const app = appWith(harness().step, createLogger('debug'));
      expect((await post(app, 'session', {})).status).toBe(200);
      expect((await post(app, 'result', { session_id: 'v-1' })).status).toBe(200);
      // An error path: a session that is not the member's.
      await post(app, 'result', { session_id: 'v-9' });
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
    expect(lines.length).toBeGreaterThan(0);
    // Every logged value, not the raw text: a timestamp such as "18:00:10.979Z" holds "0.97"
    // (merger-deployer, #949's merge group). A value leaks if it is the score, or a string holding
    // the token or the score as a number of its own.
    const values = (value: unknown): unknown[] =>
      value !== null && typeof value === 'object' ? Object.values(value).flatMap(values) : [value];
    const parsed = (line: string): unknown => {
      try {
        return JSON.parse(line) as unknown;
      } catch {
        return line;
      }
    };
    const leaks = lines.filter((line) =>
      values(parsed(line)).some(
        (value) =>
          value === 0.97 ||
          (typeof value === 'string' &&
            (value.includes('short-lived') || /(?<![\d.])0\.97(?!\d)/.test(value))),
      ),
    );
    expect(leaks).toEqual([]);
  });

  test('unwired 503, no token 401, bad bodies 422', async () => {
    expect((await post(appWith(), 'session', {})).status).toBe(503);
    expect((await post(appWith(), 'result', { session_id: 'v-1' })).status).toBe(503);
    const app = appWith(harness().step);
    expect((await post(app, 'session', {}, 'bad')).status).toBe(401);
    expect((await post(app, 'result', { manual_review: false })).status).toBe(422);
    expect((await post(app, 'result', {})).status).toBe(422);
  });

  test('rule 9: a result the client reports is refused 422 before anything is asked; only the vendor’s answer decides', async () => {
    const h = harness({ vendorResult: 'fail' });
    const app = appWith(h.step);
    await h.step.startSession(MEMBER, {});
    h.calls.length = 0;
    for (const body of [
      { session_id: 'v-1', result: 'pass' },
      { session_id: 'v-1', confidence: 0.99 },
      { result: 'pass' },
      { manual_review: true, result: 'pass' },
    ]) {
      expect((await post(app, 'result', body)).status).toBe(422);
    }
    expect(h.calls).toEqual([]);
    // The same session asked properly: the server fetches the vendor's result, which fails.
    const res = await post(app, 'result', { session_id: 'v-1' });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { result: string }).result).toBe('fail');
    expect(h.calls[0]).toBe('vendor fetch v-1');
  });
});

describe('the face template of a pass (P-1362, TRX-1137)', () => {
  const pass = async (options: Options) => {
    const h = harness(options);
    await h.step.startSession(MEMBER, {});
    const answer = await h.step.result(MEMBER, { sessionId: 'v-1' }).catch((e: unknown) => e);
    return { ...h, answer };
  };
  const resultOf = (answer: unknown) => (answer as { result: string }).result;

  test('a pass claims the session, indexes once and keeps the FaceId sealed; nothing is discarded', async () => {
    const { answer, calls } = await pass({ face: { faceId: 'face-1' } });
    expect(resultOf(answer)).toBe('pass');
    const order = calls.filter((c) => /^(claim|vendor index|complete|face )/.test(c));
    expect(order).toEqual([
      'claim row-1',
      'vendor index',
      'complete row-1 pass',
      'face row-1 sealed:row-1:face-1',
    ]);
    expect(calls).toContain('step face_check');
    expect(calls.some((c) => /^(manual|face failed|vendor discard|orphan)/.test(c))).toBe(false);
  });

  test('another request holds the claim: no index, answered as still running', async () => {
    const { answer, calls } = await pass({ face: { faceId: 'face-1' }, claim: false });
    expect((answer as ProblemError).code).toBe('illegal_state');
    expect(calls).not.toContain('vendor index');
    expect(calls.some((c) => c.startsWith('complete'))).toBe(false);
  });

  test('no face indexed: review, manual review, the failure stamped, nothing to discard', async () => {
    const { answer, calls } = await pass({ face: { faceId: null } });
    expect(resultOf(answer)).toBe('review');
    expect(calls).toContain('complete row-1 review');
    expect(calls).toContain('face failed row-1');
    expect(calls).toContain('manual row-1');
    expect(calls).not.toContain('step face_check');
    expect(calls.some((c) => c.startsWith('vendor discard'))).toBe(false);
  });

  test('path 1, the seal fails: review, and the indexed face is deleted at AWS', async () => {
    for (const seal of ['throws', 'none'] as const) {
      const { answer, calls } = await pass({ face: { faceId: 'face-1' }, seal });
      expect(resultOf(answer)).toBe('review');
      expect(calls).toContain('record liveness review 1 0.97');
      expect(calls).toContain('face failed row-1');
      expect(calls).toContain('manual row-1');
      expect(calls.some((c) => c.startsWith('face row-1'))).toBe(false);
      expect(calls).toContain('vendor discard face-1');
      expect(calls).not.toContain('step face_check');
    }
  });

  test('path 2, the recording transaction fails: the error stands and the face is deleted', async () => {
    const { answer, calls } = await pass({ face: { faceId: 'face-1' }, recordThrows: true });
    expect((answer as Error).message).toBe('connection lost');
    expect(calls).toContain('vendor discard face-1');
  });

  test('path 3, the session was completed meanwhile: the late face is deleted, the stored result stands', async () => {
    const holder: { session?: LivenessSessionRow } = {};
    const h = harness({
      face: { faceId: 'face-late' },
      // Another request recorded the result after this one read the vendor and indexed.
      afterIndex: () => {
        holder.session!.status = 'pass';
      },
    });
    await h.step.startSession(MEMBER, {});
    holder.session = h.sessions[0]!;
    const answer = await h.step.result(MEMBER, { sessionId: 'v-1' });
    expect(answer.result).toBe('pass');
    expect(h.calls.some((c) => c.startsWith('complete'))).toBe(false);
    expect(h.calls.some((c) => c.startsWith('face row-1'))).toBe(false);
    expect(h.calls).toContain('vendor discard face-late');
  });

  test('a failed delete is recorded for the worker; if that fails too, only the session id is logged', async () => {
    const recorded = await pass({ face: { faceId: 'face-1' }, seal: 'throws', discard: 'throws' });
    expect(recorded.calls).toContain('orphan row-1 face-1');
    expect(recorded.logged).toEqual([]);
    const lost = await pass({
      face: { faceId: 'face-1' },
      seal: 'throws',
      discard: 'none',
      orphan: 'throws',
    });
    expect(resultOf(lost.answer)).toBe('review');
    expect(lost.logged).toEqual([
      { message: 'possible unrecorded face', fields: { session_id: 'row-1' } },
    ]);
    expect(JSON.stringify(lost.logged)).not.toContain('face-1');
  });

  test('a vendor with no face step (the placeholder) changes nothing', async () => {
    const { answer, calls } = await pass({});
    expect(resultOf(answer)).toBe('pass');
    expect(calls.some((c) => /^(claim|face|vendor index|vendor discard)/.test(c))).toBe(false);
  });
});
