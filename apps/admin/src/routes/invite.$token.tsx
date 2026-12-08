import { Button, Notice } from '@1minitman/ui-web';
import { Link, createFileRoute, redirect } from '@tanstack/react-router';
import { AuthFrame } from '../auth/auth-frame';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import { ApiError, call, problemMessage, type ApiProblem } from '../lib/problem';
import { forgetSession } from '../lib/session';
import { PASSWORD_CHANGE_PATH } from '../lib/session-redirect';

// Admin spec A02 `/invite/:token`: the link is spent on the API (rule 16) and the admin goes
// on to set a password. The call is made by the loader, once per visit, never by an effect.
export const Route = createFileRoute('/invite/$token')({
  // Never on hover or focus of a link: opening the invite spends it.
  preload: false,
  loader: async ({ params, context }): Promise<{ problem: ApiProblem }> => {
    try {
      await call(
        api.POST('/admin/v1/invites/{token}/accept', { params: { path: { token: params.token } } }),
      );
    } catch (error) {
      if (error instanceof ApiError) return { problem: error.problem };
      throw error;
    }
    forgetSession(context.queryClient);
    // Replaces the invite address in history, so Back never spends the link again.
    throw redirect({ to: PASSWORD_CHANGE_PATH, replace: true });
  },
  pendingComponent: () => <AuthFrame title={t('admin.enrol.opening_invite')} />,
  component: InviteProblem,
});

function InviteProblem() {
  const { problem } = Route.useLoaderData();
  // One answer for a wrong, used or expired link (rule 16), so the page says one thing.
  const expired = problem.reason === 'expired' || problem.status === 404;
  return (
    <AuthFrame
      title={expired ? t('admin.enrol.expired_title') : t('admin.auth.problem_title')}
      lead={expired ? t('admin.enrol.expired_body') : undefined}
      data-testid="invite.problem"
    >
      {expired ? null : <Notice tone="error" title={problemMessage(problem)} />}
      <Button asChild variant="secondary">
        <Link to="/sign-in">{t('admin.enrol.back_to_sign_in')}</Link>
      </Button>
    </AuthFrame>
  );
}
