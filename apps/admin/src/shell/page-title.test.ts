import { describe, expect, it } from 'vitest';
import { breadcrumbsFor, documentTitle, findNavEntry } from './page-title';

describe('documentTitle', () => {
  it('carries the environment outside production', () => {
    expect(documentTitle('Member directory', 'staging')).toBe(
      '[STAGING] Member directory · 1minitman admin',
    );
    expect(documentTitle('Member directory', 'local')).toBe(
      '[LOCAL] Member directory · 1minitman admin',
    );
    expect(documentTitle('Member directory', 'production')).toBe(
      'Member directory · 1minitman admin',
    );
  });

  it('copes with no page and no environment yet', () => {
    expect(documentTitle(undefined, undefined)).toBe('1minitman admin');
    expect(documentTitle(undefined, 'demo')).toBe('[DEMO] 1minitman admin');
  });
});

describe('breadcrumbs', () => {
  it('are Group › Module, the last one without a link', () => {
    expect(breadcrumbsFor('/safety/cases')).toEqual([
      { label: 'Trust & Safety', to: '/safety/badges' },
      { label: 'Cases' },
    ]);
  });

  it('use the longest route the path sits under', () => {
    expect(findNavEntry('/members/privacy')?.item.to).toBe('/members/privacy');
    expect(findNavEntry('/members/abc/billing')?.item.to).toBe('/members');
    expect(findNavEntry('/membersx')).toBeUndefined();
  });

  it('a first-level page and an unknown path have none', () => {
    expect(breadcrumbsFor('/overview')).toEqual([]);
    expect(breadcrumbsFor('/nowhere')).toEqual([]);
  });
});
