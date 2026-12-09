import type * as NativeSentry from '@sentry/react-native';
import type * as ErrorsModule from './errors';
import type * as SentryModule from './sentry';

jest.mock('@sentry/react-native', () => ({
  init: jest.fn(),
  setTags: jest.fn(),
  captureException: jest.fn(),
  captureMessage: jest.fn(),
  wrap: jest.fn((component: unknown) => ({ wrapped: component })),
}));

const updates = {
  updateId: null as string | null,
  channel: null as string | null,
  runtimeVersion: null as string | null,
  isEmbeddedLaunch: true,
  isEmergencyLaunch: false,
  emergencyLaunchReason: null as string | null,
};
jest.mock('expo-updates', () => updates);

const DSN = 'https://key@o1.ingest.example.test/1';

/**
 * A fresh copy of the module, because "started" is remembered for the life of the app. The
 * error module is loaded with it, so both agree on what an AppError is.
 */
const load = () => {
  let sentry: typeof SentryModule | undefined;
  let errors: typeof ErrorsModule | undefined;
  let native: jest.Mocked<typeof NativeSentry> | undefined;
  jest.isolateModules(() => {
    sentry = jest.requireActual<typeof SentryModule>('./sentry');
    errors = jest.requireActual<typeof ErrorsModule>('./errors');
    native = jest.requireMock('@sentry/react-native');
  });
  if (!sentry || !errors || !native) throw new Error('The module did not load.');
  const { clientError, errorFromResponse } = errors;
  const fromApi = (reason: string, status: number) =>
    errorFromResponse(
      status,
      { type: 't', title: 't', status, instance: '/v1/x', request_id: 'req_12345678', reason },
      null,
    );
  return { sentry, native, clientError, fromApi };
};

beforeEach(() => {
  Object.assign(updates, {
    updateId: null,
    channel: null,
    runtimeVersion: null,
    isEmbeddedLaunch: true,
    isEmergencyLaunch: false,
    emergencyLaunchReason: null,
  });
});

describe('with no DSN', () => {
  it('starts nothing, sends nothing and leaves the root layout as it is', () => {
    const { sentry, native, fromApi } = load();
    const Root = () => null;

    expect(sentry.initSentry(undefined)).toBe(false);
    sentry.reportError(fromApi('internal', 500));

    expect(sentry.isSentryOn()).toBe(false);
    expect(native.init).not.toHaveBeenCalled();
    expect(native.captureException).not.toHaveBeenCalled();
    expect(sentry.withSentry(Root)).toBe(Root);
  });
});

describe('with a DSN', () => {
  it('starts once, without personal data, labelled with the environment and the update', () => {
    Object.assign(updates, {
      updateId: 'update-1',
      channel: 'preview',
      runtimeVersion: '0.1.0',
      isEmbeddedLaunch: false,
    });
    const { sentry, native } = load();

    expect(sentry.initSentry(DSN)).toBe(true);
    expect(sentry.initSentry(DSN)).toBe(true);

    expect(native.init).toHaveBeenCalledTimes(1);
    expect(native.init).toHaveBeenCalledWith(
      expect.objectContaining({
        dsn: DSN,
        environment: 'local',
        sendDefaultPii: false,
        attachScreenshot: false,
        attachViewHierarchy: false,
        // The native layer must not keep request addresses: its crash reports skip our hooks.
        enableNetworkBreadcrumbs: false,
        enableCaptureFailedRequests: false,
      }),
    );
    expect(native.setTags).toHaveBeenCalledWith({
      'update.id': 'update-1',
      'update.channel': 'preview',
      'update.runtime': '0.1.0',
      'update.embedded': 'false',
    });
    expect(native.captureMessage).not.toHaveBeenCalled();
  });

  it('labels a build that runs its embedded bundle', () => {
    const { sentry, native } = load();
    sentry.initSentry(DSN);
    expect(native.setTags).toHaveBeenCalledWith(
      expect.objectContaining({ 'update.id': 'embedded', 'update.channel': 'none' }),
    );
  });

  it('reports an emergency launch with its reason', () => {
    Object.assign(updates, { isEmergencyLaunch: true, emergencyLaunchReason: 'bad update' });
    const { sentry, native } = load();
    sentry.initSentry(DSN);
    expect(native.captureMessage).toHaveBeenCalledWith(
      expect.stringContaining('Emergency launch'),
      expect.objectContaining({ tags: { 'update.emergency_reason': 'bad update' } }),
    );
  });

  it('reports an emergency launch as "unknown" when the update library gives no reason', () => {
    Object.assign(updates, { isEmergencyLaunch: true, emergencyLaunchReason: null });
    const { sentry, native } = load();
    sentry.initSentry(DSN);
    expect(native.captureMessage).toHaveBeenCalledWith(
      expect.stringContaining('Emergency launch'),
      expect.objectContaining({ tags: { 'update.emergency_reason': 'unknown' } }),
    );
  });

  it('reports a server fault with the request id as a tag', () => {
    const { sentry, native, fromApi } = load();
    sentry.initSentry(DSN);
    const error = fromApi('internal', 500);

    sentry.reportError(error);

    expect(native.captureException).toHaveBeenCalledWith(error, {
      tags: { reason: 'internal', request_id: 'req_12345678', status: '500' },
    });
  });

  it('reports a bug in our own code with its own stack', () => {
    const { sentry, native } = load();
    sentry.initSentry(DSN);
    const bug = new TypeError('boom');

    sentry.reportError(bug);

    expect(native.captureException).toHaveBeenCalledWith(bug, { tags: { reason: 'bad_response' } });
  });

  it('never sends a thrown value that is not an Error, such as a response body', () => {
    const { sentry, native } = load();
    sentry.initSentry(DSN);
    const body = { phone: '+2348012345678', message: 'hello' };

    sentry.reportError(body);

    const [sent] = native.captureException.mock.calls[0] ?? [];
    expect(sent).toBeInstanceOf(Error);
    expect(sent).toMatchObject({ name: 'AppError', reason: 'bad_response' });
    expect(JSON.stringify(native.captureException.mock.calls)).not.toContain('2348012345678');
  });

  it('does not report expected outcomes', () => {
    const { sentry, native, clientError, fromApi } = load();
    sentry.initSentry(DSN);

    sentry.reportError(fromApi('validation', 422));
    sentry.reportError(clientError('no_connection'));

    expect(native.captureException).not.toHaveBeenCalled();
  });

  it('wraps the root layout', () => {
    const { sentry, native } = load();
    sentry.initSentry(DSN);
    const Root = () => null;
    expect(sentry.withSentry(Root)).toEqual({ wrapped: Root });
    expect(native.wrap).toHaveBeenCalledWith(Root);
  });
});

describe('scrubbing', () => {
  it('removes the request, the person and the device name from an event', () => {
    const { sentry } = load();
    const event = sentry.scrubEvent({
      type: undefined,
      message: 'kept',
      request: {
        url: 'https://api.example.test/v1/me?phone=1',
        headers: { Authorization: 'Bearer x' },
      },
      user: { id: '1', email: 'someone@example.test' },
      server_name: "Someone's iPhone",
    });
    expect(event).toEqual({ type: undefined, message: 'kept' });
  });

  it('cuts personal data out of the exception text and keeps the stack frames findable', () => {
    const { sentry } = load();
    const event = sentry.scrubEvent({
      type: undefined,
      exception: {
        values: [
          {
            type: 'Error',
            value:
              'Could not text +234 801 234 5678 or mail someone@example.test via https://api.example.test/v1/users/9f8e7d6c5b4a?token=abc',
            stacktrace: { frames: [{ filename: 'app:///index.android.bundle', function: 'send' }] },
          },
        ],
      },
      extra: { password: 'hunter2', attempt: 2 },
    });

    const text = JSON.stringify(event);
    expect(text).not.toContain('801 234 5678');
    expect(text).not.toContain('someone@example.test');
    expect(text).not.toContain('token=abc');
    expect(text).not.toContain('9f8e7d6c5b4a');
    expect(text).not.toContain('hunter2');
    expect(text).toContain('app:///index.android.bundle');
    expect(event.extra).toEqual({ password: '[redacted]', attempt: 2 });
  });

  // The rule itself is tested in `packages/redaction`. These show the app's reports go through
  // that rule and not a copy: the app's own copy had neither behaviour.
  it('keeps when a fault happened and removes the whole of a long number', () => {
    const { sentry } = load();
    const event = sentry.scrubEvent({
      type: undefined,
      message: 'Failed at 2026-12-07 03:59:13',
      extra: {
        note: 'no 12345678901234567890123',
        version: 'build 1.08031234567',
      },
    });

    expect(event.message).toBe('Failed at 2026-12-07 03:59:13');
    expect(event.extra).toEqual({ note: 'no [redacted]', version: 'build [redacted]' });
  });

  it('drops console breadcrumbs and keeps only the method and status of a request', () => {
    const { sentry } = load();
    expect(sentry.scrubBreadcrumb({ category: 'console', message: 'typed text' })).toBeNull();
    expect(
      sentry.scrubBreadcrumb({
        category: 'fetch',
        data: {
          url: 'https://api.example.test/v1/users/42?q=name',
          method: 'GET',
          status_code: 200,
        },
      }),
    ).toEqual({ category: 'fetch', data: { method: 'GET', status_code: 200 } });
    expect(sentry.scrubBreadcrumb({ category: 'xhr' })).toEqual({
      category: 'xhr',
      data: { method: undefined, status_code: undefined },
    });
  });

  it('keeps a navigation breadcrumb but not the token a deep link carried', () => {
    const { sentry } = load();
    expect(
      sentry.scrubBreadcrumb({
        category: 'navigation',
        data: { from: '/specs', to: '/invite/a1b2c3d4e5f6?token=secret-value' },
      }),
    ).toEqual({ category: 'navigation', data: { from: '/specs', to: '/invite/[id]' } });
  });
});
