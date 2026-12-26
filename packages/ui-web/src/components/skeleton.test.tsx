import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LoadingRegion, Skeleton } from './skeleton';

describe('LoadingRegion', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const view = (loading: boolean) => (
    <LoadingRegion
      loading={loading}
      label="Loading members"
      skeleton={<Skeleton className="h-4 w-40" />}
    >
      <p>8 members</p>
    </LoadingRegion>
  );

  it('marks the region busy at once but shows the skeleton only after 300 ms', () => {
    const { container } = render(view(true));
    const region = screen.getByRole('status', { name: 'Loading members' });
    // P-1080 (TRX-856): the busy marker is on the content inside the live region.
    expect(region.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(container.querySelector('.animate-skeleton')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(299);
    });
    expect(container.querySelector('.animate-skeleton')).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(container.querySelector('.animate-skeleton')).not.toBeNull();
  });

  it('puts its label in the live region as text once the skeleton shows (P-1080 (TRX-856))', () => {
    render(view(true));
    const region = screen.getByRole('status', { name: 'Loading members' });
    expect(region).not.toHaveAttribute('aria-busy');
    expect(region.textContent).toBe('');
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(region).toHaveTextContent('Loading members');
  });

  it('never shows a skeleton when the load finishes inside 300 ms', () => {
    const { container, rerender } = render(view(true));
    act(() => {
      vi.advanceTimersByTime(200);
    });
    rerender(view(false));
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(container.querySelector('.animate-skeleton')).toBeNull();
    expect(screen.getByText('8 members')).toBeVisible();
  });
});
