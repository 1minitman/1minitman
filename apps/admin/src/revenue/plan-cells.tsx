import { StatusBadge } from '@1minitman/ui-web';
import { t, type MessageKey } from '../lib/i18n';
import { isTbd } from '../lib/plans';

// A21's shared cells (MOD-10-ADM-03, P-1209): a price's interval in words, and its store product
// id with "Not set" while it is still a `TBD:` placeholder (OD-12; GAP-MOD10-91).

export const intervalLabel = (interval: string) =>
  t(`admin.plans.interval_${interval}` as MessageKey);

export function StoreProductId({ id }: { id: string }) {
  return (
    <span className="flex flex-wrap items-center gap-1">
      <span className="font-mono text-body-sm break-all">{id}</span>
      {isTbd(id) ? (
        <span data-testid="plans.not_set">
          <StatusBadge tone="warning">{t('admin.plans.not_set')}</StatusBadge>
        </span>
      ) : null}
    </span>
  );
}
