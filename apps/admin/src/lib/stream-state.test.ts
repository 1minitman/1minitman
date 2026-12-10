import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { setStreamConnected, streamConnected, useStreamConnected } from './stream-state';

afterEach(() => setStreamConnected(false));

describe('stream state', () => {
  it('starts down', () => {
    expect(streamConnected()).toBe(false);
  });
  it('tells every reader when the stream connects and drops', () => {
    const { result, unmount } = renderHook(() => useStreamConnected());
    expect(result.current).toBe(false);
    act(() => setStreamConnected(true));
    expect(result.current).toBe(true);
    expect(streamConnected()).toBe(true);
    act(() => setStreamConnected(true));
    expect(result.current).toBe(true);
    act(() => setStreamConnected(false));
    expect(result.current).toBe(false);
    unmount();
    // A reader that is gone is no longer told.
    setStreamConnected(true);
    expect(streamConnected()).toBe(true);
  });
});
