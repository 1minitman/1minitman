import { SlaTimer } from '@1minitman/ui-web';
import { formatSla } from '../lib/labels';
import type { AdminDispute } from '../lib/refunds';

// A20's evidence deadline (P-0890), shared by the disputes list and a dispute's page.

/** The evidence deadline: a countdown while it can be answered, "—" once it is decided or past. */
export function DueCell({ item }: { item: AdminDispute }) {
  if (!item.evidence_due_by || item.status !== 'needs_response' || item.decision !== null) {
    return <span>—</span>;
  }
  return (
    <span data-testid="disputes.due">
      <SlaTimer dueAt={new Date(item.evidence_due_by)} formatLabel={formatSla} />
    </span>
  );
}
