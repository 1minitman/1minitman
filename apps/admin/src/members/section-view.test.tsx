import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SectionView, type Row } from './section-view';

// P-1417 (TRX-1192): A10's data-requests tab words a deletion's state from its status and the
// storage objects still pending (P-1406); an executed row with objects left never reads as done.
const deletion = (id: string, status: string, objects_pending: number): Row => ({
  id,
  status,
  requested_at: '2026-12-01T10:00:00.000Z',
  scheduled_for: '2026-12-31T10:00:00.000Z',
  cancelled_at: null,
  executed_at: status === 'executed' ? '2026-12-31T10:05:00.000Z' : null,
  objects_pending,
  detail: null,
});

const renderDeletions = (items: Row[], tab: 'data-requests' | 'overview' = 'data-requests') =>
  render(
    <SectionView
      tab={tab}
      section="deletions"
      page={{ items, next_cursor: null }}
      reveal={() => null}
      canReveal={false}
    />,
  );

describe('SectionView: data-requests deletions', () => {
  it('an executed deletion with objects left reads as erasing, at 0 as deleted', () => {
    renderDeletions([
      deletion('0191a2b3-c4d5-7e6f-8a9b-000000000001', 'executed', 3),
      deletion('0191a2b3-c4d5-7e6f-8a9b-000000000002', 'executed', 0),
      deletion('0191a2b3-c4d5-7e6f-8a9b-000000000003', 'scheduled', 0),
    ]);
    const states = screen.getAllByTestId('member360.deletion-state');
    expect(states.map((state) => state.dataset.state)).toEqual([
      'erasing',
      'complete',
      'scheduled',
    ]);
    expect(states[0]).toHaveTextContent('Rows erased, files still to delete: 3');
    expect(states[0]).not.toHaveTextContent('Deleted');
    expect(states[1]).toHaveTextContent('Deleted');
    expect(states[2]).toHaveTextContent('Scheduled');
    // Every field the API sent is still shown (rule 6), the count included.
    const first = screen.getAllByTestId('member360.row')[0]!;
    expect(within(first).getByText('objects pending')).toBeInTheDocument();
    expect(within(first).getByText('3')).toBeInTheDocument();
  });

  it('a status the console does not know is shown as sent', () => {
    renderDeletions([deletion('0191a2b3-c4d5-7e6f-8a9b-000000000004', 'purged', 0)]);
    const state = screen.getByTestId('member360.deletion-state');
    expect(state.dataset.state).toBe('');
    expect(state).toHaveTextContent('purged');
  });

  it('only the data-requests deletions section is worded this way', () => {
    renderDeletions([deletion('0191a2b3-c4d5-7e6f-8a9b-000000000005', 'executed', 3)], 'overview');
    expect(screen.queryByTestId('member360.deletion-state')).toBeNull();
    expect(screen.getByText('executed')).toBeInTheDocument();
  });
});
