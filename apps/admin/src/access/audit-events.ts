import { auditAppended, type AuditAppended } from '../lib/audit';

// A07 "Follow live" (MOD-01-ADM-05b): `audit.appended` reaches every holder of `audit.read` on
// the console's one stream (`auth/session-watch.tsx`). The audit log subscribes here while its
// toggle is on; nothing listens otherwise.

export const AUDIT_APPENDED = 'audit.appended';

type Listener = (row: AuditAppended) => void;
const listeners = new Set<Listener>();

/** Called for each new audit row until the returned function is called. */
export const onAuditAppended = (listener: Listener) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Passes the stream's audit events to whoever follows them. */
export const listenForAudit = (source: Pick<EventSource, 'addEventListener'>) => {
  source.addEventListener(AUDIT_APPENDED, (event) => {
    const row = auditAppended((event as MessageEvent<string>).data);
    if (row) for (const listener of listeners) listener(row);
  });
};
