import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { initDensity, useDensity } from './density';
import { initTheme, useTheme } from './theme';

const root = document.documentElement;

describe('density', () => {
  it('is Comfortable by default and stores Compact for this browser', () => {
    const { result } = renderHook(() => useDensity());
    expect(result.current.density).toBe('comfortable');
    expect(root).not.toHaveAttribute('data-density');

    act(() => result.current.setDensity('compact'));
    expect(root).toHaveAttribute('data-density', 'compact');
    expect(localStorage.getItem('mm-density')).toBe('compact');

    act(() => result.current.setDensity('comfortable'));
    expect(root).not.toHaveAttribute('data-density');
    expect(localStorage.getItem('mm-density')).toBeNull();
  });

  it('applies the stored choice before the first render, and ignores a value it does not know', () => {
    localStorage.setItem('mm-density', 'compact');
    initDensity();
    expect(root).toHaveAttribute('data-density', 'compact');
    localStorage.setItem('mm-density', 'tiny');
    initDensity();
    expect(root).not.toHaveAttribute('data-density');
  });

  it('still works when storage is blocked', () => {
    const blocked = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    const { result } = renderHook(() => useDensity());
    act(() => result.current.setDensity('compact'));
    expect(root).toHaveAttribute('data-density', 'compact');
    blocked.mockRestore();
  });
});

describe('theme', () => {
  it('follows the system until a theme is chosen, and remembers the choice', () => {
    const { result } = renderHook(() => useTheme());
    expect(result.current.theme).toBe('system');
    act(() => result.current.setTheme('dark'));
    expect(root).toHaveAttribute('data-theme', 'dark');
    act(() => result.current.setTheme('system'));
    expect(root).not.toHaveAttribute('data-theme');
    localStorage.setItem('mm-theme', 'light');
    initTheme();
    expect(root).toHaveAttribute('data-theme', 'light');
  });
});
