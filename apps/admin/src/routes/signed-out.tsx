import { Button } from '@1minitman/ui-web';
import { Link, createFileRoute } from '@tanstack/react-router';
import { AuthFrame } from '../auth/auth-frame';
import { t, type MessageKey } from '../lib/i18n';
import { SIGNED_OUT_REASONS, type SignedOutReason } from '../lib/session-redirect';
import { useValidSearch } from '../lib/route-search';

const isReason = (value: unknown): value is SignedOutReason =>
  (SIGNED_OUT_REASONS as readonly unknown[]).includes(value);

// Admin spec A02 `/signed-out?reason=`: why the session is over, and the way back in.
export const Route = createFileRoute('/signed-out')({
  validateSearch: (search: Record<string, unknown>): { reason?: SignedOutReason } =>
    isReason(search.reason) ? { reason: search.reason } : {},
  component: SignedOut,
});

const TEXT: Record<SignedOutReason, { title: MessageKey; body: MessageKey }> = {
  'signed-out': { title: 'admin.auth.signed_out_title', body: 'admin.auth.signed_out_body' },
  'session-ended': {
    title: 'admin.auth.session_ended_title',
    body: 'admin.auth.session_ended_body',
  },
  'access-changed': {
    title: 'admin.auth.access_changed_title',
    body: 'admin.auth.access_changed_body',
  },
  'signed-out-elsewhere': {
    title: 'admin.auth.elsewhere_title',
    body: 'admin.auth.elsewhere_body',
  },
};

function SignedOut() {
  // Checked again here: the address bar can hold anything, and an unknown reason is plain
  // "signed out".
  const search = useValidSearch(Route);
  const reason = isReason(search.reason) ? search.reason : 'signed-out';
  const text = TEXT[reason];
  return (
    <AuthFrame title={t(text.title)} lead={t(text.body)} step={reason} data-testid="signed-out">
      <Button asChild>
        <Link to="/sign-in" data-testid="signed-out.sign-in">
          {t('admin.auth.sign_in_again')}
        </Link>
      </Button>
    </AuthFrame>
  );
}
