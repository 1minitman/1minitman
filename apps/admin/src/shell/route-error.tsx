import { ErrorState } from '@1minitman/ui-web';
import { useRouter } from '@tanstack/react-router';
import { useEffect } from 'react';
import { t } from '../lib/i18n';
import { errorStateLabels } from '../lib/labels';
import { reportError } from '../lib/telemetry';

// The page's own code may still be arriving when the reload settles, so the heading is looked
// for over a short while rather than once.
const HEADING_TRIES = 20;
const HEADING_WAIT_MS = 50;

/** After a retry the button is gone: focus goes to the page's heading, unless the admin moved it. */
const focusPageHeading = (triesLeft = HEADING_TRIES) => {
  window.setTimeout(
    () => {
      const main = document.getElementById('main');
      const heading = main?.querySelector<HTMLElement>('h1');
      if (heading) {
        if (!main?.contains(document.activeElement)) heading.focus();
      } else if (triesLeft > 0) {
        focusPageHeading(triesLeft - 1);
      } else if (!main?.contains(document.activeElement)) {
        main?.focus();
      }
    },
    triesLeft === HEADING_TRIES ? 0 : HEADING_WAIT_MS,
  );
};

/**
 * Shown in place of a page that threw while rendering or loading (admin spec section 1.5).
 * The rest of the shell stays usable. The error goes to the browser console and, when the build
 * has `VITE_ADMIN_SENTRY_DSN`, to Sentry, once per error (P-1088).
 */
export const RouteError = ({ error }: { error: unknown }) => {
  const router = useRouter();
  useEffect(() => {
    console.error(error);
    reportError(error);
  }, [error]);
  return (
    <ErrorState
      title={t('admin.shell.error_title')}
      message={t('admin.shell.error_body')}
      onRetry={() =>
        // The button goes when the page loads, so focus moves to the page's heading: the
        // path has not changed, and the shell only moves focus on a new path.
        void router
          .invalidate()
          .then(() => focusPageHeading())
          // A reload that fails again shows this page again; there is nothing more to do here.
          .catch(() => undefined)
      }
      labels={errorStateLabels()}
      headingLevel={2}
    />
  );
};
