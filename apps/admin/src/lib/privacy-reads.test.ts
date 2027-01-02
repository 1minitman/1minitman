import { describe, expect, it } from 'vitest';
import { consentsQueryOf, exportBadge, exportsQueryOf, formatBytes } from './privacy-reads';

// A36 read tabs (P-1450, TRX-1225): the pure helpers.
const ID = '0191a2b3-c4d5-7e6f-8a9b-c0c0c0c0c0c1';

describe('exportsQueryOf', () => {
  it('sends the status filter and the cursor only', () => {
    expect(exportsQueryOf({ tab: 'exports', export_status: 'failed' }, 'c1')).toEqual({
      status: 'failed',
      cursor: 'c1',
    });
    expect(exportsQueryOf({ tab: 'exports' }, undefined)).toEqual({});
  });
});

describe('consentsQueryOf', () => {
  it('sends the kind; the member (lower case) only when looked up; the cursor only with a member', () => {
    expect(
      consentsQueryOf({ tab: 'consents', consent_kind: 'marketing' }, undefined, 'c1'),
    ).toEqual({ kind: 'marketing' });
    expect(consentsQueryOf({ tab: 'consents' }, ` ${ID.toUpperCase()} `, 'c2')).toEqual({
      user_id: ID,
      cursor: 'c2',
    });
  });
});

describe('exportBadge', () => {
  it('words every status, with a signal only where it needs attention', () => {
    expect(exportBadge('ready')).toEqual({ tone: 'success', form: 'outline', label: 'Ready' });
    expect(exportBadge('failed')).toMatchObject({ tone: 'error', label: 'Failed' });
    expect(exportBadge('held')).toMatchObject({ tone: 'warning', label: 'Held' });
    expect(exportBadge('requested')).toMatchObject({ tone: 'neutral', form: 'dashed' });
    expect(exportBadge('expired')).toMatchObject({ tone: 'neutral', form: 'soft' });
    expect(exportBadge('building').label).toBe('Building');
  });
});

describe('formatBytes', () => {
  it('bytes, then KB, MB and GB to one decimal, from digits or a number', () => {
    expect(formatBytes('812')).toBe('812 B');
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes('4300')).toBe('4.2 KB');
    expect(formatBytes(13 * 1024 * 1024)).toBe('13.0 MB');
    expect(formatBytes('5368709120')).toBe('5.0 GB');
  });
});
