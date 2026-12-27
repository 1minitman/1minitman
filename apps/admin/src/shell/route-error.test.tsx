import { render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RouteError } from './route-error';

// P-1088 (TRX-864): a page that fails is reported, once per error, through the console's
// reporter (`reportError`, a no-op without `VITE_ADMIN_SENTRY_DSN`). What reaches Sentry is
// tested by Playwright (e2e/error-reporting.spec.ts).

const reported = vi.hoisted(() => [] as unknown[]);
vi.mock('../lib/telemetry', () => ({ reportError: (error: unknown) => reported.push(error) }));
vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({ invalidate: () => Promise.resolve() }),
}));

describe('RouteError', () => {
  const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  afterEach(() => {
    reported.length = 0;
    quiet.mockClear();
  });

  it('reports the error once, however often the page renders again', () => {
    const error = new Error('page failed');
    const { rerender } = render(<RouteError error={error} />);
    rerender(<RouteError error={error} />);
    rerender(<RouteError error={error} />);
    expect(reported).toEqual([error]);
    // A new error is a new report.
    const next = new Error('page failed again');
    rerender(<RouteError error={next} />);
    expect(reported).toEqual([error, next]);
  });
});
