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

// P-1080 (TRX-856): an `aria-label` on a plain span is not read, so the spoken form is
// visually hidden text and the figures are hidden from assistive technology instead.
export function Money({ cents, testId }: { cents: number; testId?: string }) {
  return (
    <span className="font-mono tabular-nums">
      <span aria-hidden data-testid={testId}>
        {usd(cents)}
      </span>
      <span className="sr-only" data-testid={testId ? `${testId}.words` : undefined}>
        {usdWords(cents)}
      </span>
    </span>
  );
}

/** A proration credit, shown as A19 does: "− $1.67 credit". */
export function Credit({ cents }: { cents: number }) {
  return (
    <span className="font-mono tabular-nums text-fg-2">
      <span aria-hidden data-testid="billing.credit">
        {t('admin.billing.credit', { amount: usd(cents) })}
      </span>
      <span className="sr-only" data-testid="billing.credit.words">
        {t('admin.billing.credit_words', { amount: usdWords(cents) })}
      </span>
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

/** P-1203 (GAP-MOD10-41): a store trial billing.sync flagged (TRX-300); nothing when unflagged. */
export function TrialFlagBadge({ flag }: { flag: string | null }) {
  if (!flag) return null;
  return (
    <span data-testid="billing.trial_flag">
      <StatusBadge tone="warning">
        {t(`admin.billing.trial_flag_${flag}` as MessageKey)}
      </StatusBadge>
    </span>
  );
}

/**
 * P-1305 (GAP-MOD10-101): a store purchase billing.sync flagged for review (bought before the
 * member was verified; the store cannot refuse it); nothing when unflagged.
 */
export function ReviewFlagBadge({ flag }: { flag: string | null }) {
  if (!flag) return null;
  return (
    <span data-testid="billing.review_flag">
      <StatusBadge tone="warning">
        {t(`admin.billing.review_flag_${flag}` as MessageKey)}
      </StatusBadge>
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
