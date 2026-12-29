import { act, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { setPublished } from '../lib/i18n';
import { renderWithQueries } from '../test-support/render';
import { Frame } from './frame';

// P-1251 (TRX-1025; GAP-MOD00-66): the name beside the mark is the catalogue's `brand.name`, so
// a published catalogue changes it like any other line. The health check never answers here.
vi.mock('../lib/api', () => ({
  healthQuery: { queryKey: ['system', 'health'], queryFn: () => new Promise(() => {}) },
}));
vi.mock('../maintenance/maintenance-banner', () => ({ MaintenanceBanner: () => null }));

afterEach(() => setPublished({}));

describe('Frame', () => {
  test('the wordmark and the tab title read brand.name', () => {
    renderWithQueries(
      <Frame title="Sign in" step="sign-in">
        body
      </Frame>,
    );
    expect(screen.getByTestId('frame.wordmark')).toHaveTextContent('1minitman');
    expect(document.title).toBe('Sign in · 1minitman');
  });

  test('a published brand.name replaces the bundled one', () => {
    setPublished({ 'brand.name': 'Published name' });
    renderWithQueries(
      <Frame title="Sign in" step="sign-in">
        body
      </Frame>,
    );
    expect(screen.getByTestId('frame.wordmark')).toHaveTextContent('Published name');
    expect(document.title).toBe('Sign in · Published name');
  });

  test('P-1254: a catalogue published while the page is open updates the tab title too', () => {
    renderWithQueries(
      <Frame title="Sign in" step="sign-in">
        body
      </Frame>,
    );
    expect(document.title).toBe('Sign in · 1minitman');
    act(() => setPublished({ 'brand.name': 'Published name' }));
    expect(screen.getByTestId('frame.wordmark')).toHaveTextContent('Published name');
    expect(document.title).toBe('Sign in · Published name');
  });
});
