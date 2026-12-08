import { ErrorState } from '@1minitman/ui-web';
import { useRouter } from '@tanstack/react-router';
import { t } from '../lib/i18n';
import { errorStateLabels } from '../lib/labels';

/**
 * Shown in place of a page that threw while rendering or loading (admin spec section 1.5).
 * The rest of the shell stays usable. The error itself goes to the console for now; it is
 * reported to Sentry once the DSN is set (the reporter is wired with that setting).
 */
export const RouteError = ({ error }: { error: unknown }) => {
  const router = useRouter();
  console.error(error);
  return (
    <ErrorState
      title={t('admin.shell.error_title')}
      message={t('admin.shell.error_body')}
      onRetry={() =>
        // The button goes when the page loads, so focus moves to the page's heading: the
        // path has not changed, and the shell only moves focus on a new path.
        void router.invalidate().then(() => {
          window.setTimeout(() => {
            const main = document.getElementById('main');
            if (!main?.contains(document.activeElement)) {
              (main?.querySelector<HTMLElement>('h1') ?? main)?.focus();
            }
          }, 0);
        })
      }
      labels={errorStateLabels()}
      headingLevel={2}
    />
  );
};
