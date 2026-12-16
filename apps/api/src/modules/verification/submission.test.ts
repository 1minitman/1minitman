import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_BADGE_SLA_HOURS,
  fixStepRedone,
  missingBeforePay,
  refundStateOf,
  slaHoursOf,
} from './domain/submission';
import { badgePaymentFor } from './infrastructure/badge-payment';

// Submit and fix rules without a database (MOD-06-API-05, P-0415, TRX-224; rules 2, 12, 14, 15).

const nothing = { newMainPhotoAccepted: false, profileChanged: false };

describe('submit and fix rules', () => {
  test('badge.sla_hours: a positive whole number, else the seeded 24', () => {
    expect(slaHoursOf(48)).toBe(48);
    expect(slaHoursOf(1)).toBe(1);
    for (const bad of [0, -3, 2.5, '24', null, undefined]) {
      expect(slaHoursOf(bad)).toBe(DEFAULT_BADGE_SLA_HOURS);
    }
    expect(DEFAULT_BADGE_SLA_HOURS).toBe(24);
  });

  test('every step but pay must be done before payment is checked', () => {
    expect(missingBeforePay([])).toEqual([
      'phone',
      'consent',
      'photo',
      'face_check',
      'about',
      'vibe',
      'media',
    ]);
    const allButPay = [
      'phone',
      'consent',
      'photo',
      'face_check',
      'about',
      'vibe',
      'media',
    ] as const;
    expect(missingBeforePay(allButPay)).toEqual([]);
    expect(missingBeforePay(allButPay.filter((s) => s !== 'vibe'))).toEqual(['vibe']);
  });

  test('a recorded fix step is redone once recorded again', () => {
    for (const step of ['phone', 'consent', 'face_check', 'vibe'] as const) {
      expect(fixStepRedone(step, [], nothing)).toBe(false);
      expect(fixStepRedone(step, [step], nothing)).toBe(true);
    }
  });

  test('photo and media are redone by a newer accepted main photo; about by a changed, set bio', () => {
    for (const step of ['photo', 'media'] as const) {
      // Still accepted from before the decision: not redone.
      expect(fixStepRedone(step, ['photo', 'media'], nothing)).toBe(false);
      expect(fixStepRedone(step, [], { ...nothing, newMainPhotoAccepted: true })).toBe(true);
    }
    expect(fixStepRedone('about', ['about'], nothing)).toBe(false);
    expect(fixStepRedone('about', [], { ...nothing, profileChanged: true })).toBe(false);
    expect(fixStepRedone('about', ['about'], { ...nothing, profileChanged: true })).toBe(true);
  });

  test('pay is never a fix step: no new charge', () => {
    expect(
      fixStepRedone('pay', ['pay'], { newMainPhotoAccepted: true, profileChanged: true }),
    ).toBe(false);
  });

  test("B10's refund state from refunds.status", () => {
    expect(refundStateOf(null)).toBe('none');
    for (const s of ['pending_approval', 'pending', 'processing'])
      expect(refundStateOf(s)).toBe('pending');
    expect(refundStateOf('succeeded')).toBe('succeeded');
    expect(refundStateOf('failed')).toBe('failed');
    expect(refundStateOf('cancelled')).toBe('failed');
  });

  test('the payment adapter: production reads real purchases only; every other environment the sandbox', () => {
    expect(badgePaymentFor('production').name).toBe('reader');
    for (const env of ['local', 'test', 'staging'])
      expect(badgePaymentFor(env).name).toBe('sandbox');
  });
});
