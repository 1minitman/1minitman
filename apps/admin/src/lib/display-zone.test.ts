import { describe, expect, it } from 'vitest';
import { displayZone, zoneLabel } from './display-zone';

describe('displayZone (P-1348, GAP-MOD00-05)', () => {
  const browser = () => 'Africa/Lagos';

  it('uses the admin setting when the browser knows the zone', () => {
    expect(displayZone('Asia/Tokyo', browser)).toEqual({ zone: 'Asia/Tokyo', label: 'GMT+9' });
    expect(displayZone('UTC', browser).zone).toBe('UTC');
  });

  it('keeps the browser zone when the setting is unset or unknown', () => {
    for (const setting of [null, undefined, '', 'Not/AZone']) {
      expect(displayZone(setting, browser).zone).toBe('Africa/Lagos');
    }
  });

  it('labels a zone by its short name, else the zone itself', () => {
    expect(zoneLabel('Asia/Tokyo', new Date('2026-12-31T12:00:00Z'))).toBe('GMT+9');
  });
});
