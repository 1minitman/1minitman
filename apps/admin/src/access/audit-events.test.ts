import { describe, expect, it, vi } from 'vitest';
import { AUDIT_APPENDED, listenForAudit, onAuditAppended } from './audit-events';

const fakeSource = () => {
  const handlers = new Map<string, (event: Event) => void>();
  return {
    addEventListener: (type: string, handler: (event: Event) => void) => {
      handlers.set(type, handler);
    },
    emit: (type: string, data: string) => handlers.get(type)?.(new MessageEvent(type, { data })),
  };
};

describe('audit events', () => {
  it('passes each new row to the followers, until they stop', () => {
    const source = fakeSource();
    listenForAudit(source as unknown as Pick<EventSource, 'addEventListener'>);
    const follower = vi.fn();
    const stop = onAuditAppended(follower);
    const row = { id: '44821', action: 'role.update', created_at: '2026-11-19T20:14:02Z' };
    source.emit(AUDIT_APPENDED, JSON.stringify({ type: AUDIT_APPENDED, data: row }));
    expect(follower).toHaveBeenCalledWith(row);

    source.emit(AUDIT_APPENDED, 'not json');
    expect(follower).toHaveBeenCalledTimes(1);

    stop();
    source.emit(AUDIT_APPENDED, JSON.stringify({ type: AUDIT_APPENDED, data: row }));
    expect(follower).toHaveBeenCalledTimes(1);
  });
});
