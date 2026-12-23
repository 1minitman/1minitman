import { StatusBadge } from '@1minitman/ui-web';
import { Link } from '@tanstack/react-router';
import { useHolds } from '../access/rbac-queries';
import { shortId, usd, usdWords } from '../lib/billing';
import { t, type MessageKey } from '../lib/i18n';

// A19's shared cells (P-0888): the member as their short id, a link to Member 360 for users.read
// holders (coordinator, 23 Dec 2026: no API change); money right-aligned in tabular figures, read
// aloud in words; the provider's name; a sandbox row badged (dashed), never summed.

export function MemberCell({ userId }: { userId: string }) {
  const { holds } = useHolds();
  const label = <span className="font-mono">{shortId(userId)}</span>;
  if (!holds('users.read')) return <span data-testid="billing.member">{label}</span>;
  return (
    <Link
      to="/members/$memberId"
      params={{ memberId: userId }}
      className="underline"
      data-testid="billing.member"
    >
      {label}
    </Link>
  );
}

export function Money({ cents, testId }: { cents: number; testId?: string }) {
  return (
    <span className="font-mono tabular-nums" aria-label={usdWords(cents)} data-testid={testId}>
      {usd(cents)}
    </span>
  );
}

/** A proration credit, shown as A19 does: "− $1.67 credit". */
export function Credit({ cents }: { cents: number }) {
  return (
    <span
      className="font-mono tabular-nums text-fg-2"
      aria-label={t('admin.billing.credit_words', { amount: usdWords(cents) })}
      data-testid="billing.credit"
    >
      {t('admin.billing.credit', { amount: usd(cents) })}
    </span>
  );
}

export const providerLabel = (provider: string) =>
  t(`admin.billing.provider_${provider}` as MessageKey);

export function EnvironmentBadge({ environment }: { environment: string }) {
  if (environment !== 'sandbox') return null;
  return (
    <span className="ml-2 rounded-sm border border-dashed border-border-strong px-1 text-caption">
      <span data-testid="billing.sandbox">{t('admin.billing.sandbox')}</span>
    </span>
  );
}

export function StatusCell({ status }: { status: string }) {
  const tone =
    status === 'active' || status === 'succeeded'
      ? 'success'
      : status === 'grace' || status === 'pending' || status === 'on_hold'
        ? 'warning'
        : status === 'failed' || status === 'revoked' || status === 'disputed'
          ? 'error'
          : 'neutral';
  return (
    <span data-testid="billing.status">
      <StatusBadge tone={tone}>{status}</StatusBadge>
    </span>
  );
}
