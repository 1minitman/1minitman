import { t, type MessageKey } from '../lib/i18n';
import { readUserAgent } from '../lib/user-agent';
import { formatDayTime } from './format';

/** What a session row says about itself, in `GET /me/sessions` and `GET /admin-sessions`. */
export interface SessionFacts {
  user_agent: string | null;
  factor: { label: string; kind: string } | null;
  ip_city: string | null;
  ip_country: string | null;
  created_at: string;
}

/** "Chrome on macOS", read from the user agent; never the raw string. */
export const deviceText = (session: Pick<SessionFacts, 'user_agent'>) => {
  const device = readUserAgent(session.user_agent);
  return device ? t('admin.sessions.device', { ...device }) : t('admin.sessions.device_unknown');
};

/** The factor the sign-in used: its label and kind; a recovery code has no factor. */
export const methodText = ({ factor }: Pick<SessionFacts, 'factor'>) => {
  if (!factor) return t('admin.sessions.method_recovery');
  const kind = t(
    factor.kind === 'webauthn' ? 'admin.security.kind_passkey' : 'admin.security.kind_app',
  );
  return `${factor.label} · ${kind}`;
};

export const placeText = ({ ip_city, ip_country }: Pick<SessionFacts, 'ip_city' | 'ip_country'>) =>
  [ip_city, ip_country].filter(Boolean).join(', ');

/** Names one session for a screen reader and for the confirmations: device, place, start. */
export const sessionLabel = (session: SessionFacts) =>
  [deviceText(session), placeText(session), formatDayTime(session.created_at)]
    .filter(Boolean)
    .join(' · ');

const REVOKED: Record<string, MessageKey> = {
  sign_out: 'admin.sessions.status_revoked_sign_out',
  sign_out_others: 'admin.sessions.status_revoked_sign_out_others',
  password_changed: 'admin.sessions.status_revoked_password_changed',
  admin: 'admin.sessions.status_revoked_admin',
};

/** A session's state in words; a revoked one says why when the reason is known. */
export const sessionStatusText = ({
  status,
  revoke_reason,
}: {
  status: string;
  revoke_reason?: string | null;
}) => {
  if (status === 'live') return t('admin.sessions.status_live');
  if (status === 'idle') return t('admin.sessions.status_idle');
  if (status === 'expired') return t('admin.sessions.status_expired');
  return t(REVOKED[revoke_reason ?? ''] ?? 'admin.sessions.status_revoked');
};
