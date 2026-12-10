import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Check } from 'lucide-react';
import { approvalsChip } from '../lib/console-shell';
import { t } from '../lib/i18n';
import { waitingApprovalsQuery } from './console-queries';

// "N waiting for you" (admin spec A04, board A-A04a; GAP-MOD00-84): how many requests the admin
// may decide (`GET /approvals/count`), linking to the approvals list. Shown only to an admin who
// may read approvals; not at zero, and not while the latest read failed, so a stale count never
// shows. Read again on the approval events and every 30 s.

export const ApprovalsChip = ({ canRead }: { canRead: boolean }) => {
  const waiting = useQuery({ ...waitingApprovalsQuery, enabled: canRead });
  const label =
    canRead && waiting.data && !waiting.isError ? approvalsChip(waiting.data.count) : undefined;
  if (!label) return null;
  return (
    <Link
      to="/access/approvals"
      search={{ tab: 'waiting' }}
      title={t('admin.approvals_chip.title')}
      data-testid="shell.approvals-chip"
      className="inline-flex h-10 shrink-0 items-center gap-1.5 rounded-sm px-2.5 text-body-sm font-bold hover:bg-surface max-md:hidden"
    >
      <Check aria-hidden focusable={false} className="size-4" />
      {label}
    </Link>
  );
};
