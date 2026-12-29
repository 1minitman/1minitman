import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { pageShow } from '../test-support/render';
import { useOnRestoredFromCache } from './use-restored-from-cache';

// P-1246 (TRX-1020): the hook runs its callback only when the page comes back from the
// back-forward cache, always the latest callback, and stops listening when it unmounts.

describe('useOnRestoredFromCache', () => {
  it('runs on a restore from the cache only, with the latest callback, until unmounted', () => {
    const first = vi.fn();
    const second = vi.fn();
    const { rerender, unmount } = renderHook(({ fn }) => useOnRestoredFromCache(fn), {
      initialProps: { fn: first },
    });
    pageShow(false);
    expect(first).not.toHaveBeenCalled();
    pageShow(true);
    expect(first).toHaveBeenCalledTimes(1);
    rerender({ fn: second });
    pageShow(true);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    unmount();
    pageShow(true);
    expect(second).toHaveBeenCalledTimes(1);
  });
});
