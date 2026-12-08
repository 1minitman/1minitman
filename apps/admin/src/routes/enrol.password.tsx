import { useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { AuthFrame } from '../auth/auth-frame';
import { NewPasswordForm } from '../auth/new-password-form';
import { Stepper } from '../auth/stepper';
import { requireSession } from '../lib/guard';
import { t } from '../lib/i18n';
import { meQuery, pendingSetupPath } from '../lib/session';

// Admin spec A02: the first password of an invited admin, or a password a super admin has
// asked to be changed (rule 49). Nothing else is reachable until it is set.
export const Route = createFileRoute('/enrol/password')({
  beforeLoad: ({ context }) => requireSession(context.queryClient),
  component: SetPassword,
});

function SetPassword() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { data: me } = useSuspenseQuery(meQuery);
  const invited = me.session.kind === 'enrolment' && !me.enrolment.password_set;

  const done = async () => {
    const fresh = await queryClient.fetchQuery({ ...meQuery, staleTime: 0 });
    await navigate({ to: pendingSetupPath(fresh) ?? '/overview' });
  };

  return (
    <AuthFrame
      title={t(invited ? 'admin.enrol.set_password_title' : 'admin.enrol.change_password_title')}
      lead={
        invited
          ? t('admin.enrol.welcome', { name: me.admin.display_name || me.admin.full_name })
          : t('admin.enrol.change_password_body')
      }
      before={me.session.kind === 'enrolment' ? <Stepper current="password" /> : undefined}
      data-testid="enrol.password"
    >
      <NewPasswordForm
        email={me.admin.email}
        minLength={me.settings.password_min_length}
        submitLabel={t('admin.auth.continue')}
        lockedHint={t('admin.enrol.continue_why')}
        onDone={() => void done()}
      />
    </AuthFrame>
  );
}
