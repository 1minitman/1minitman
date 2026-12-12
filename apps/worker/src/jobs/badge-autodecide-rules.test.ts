import { describe, expect, test } from 'bun:test';
import { evaluate, parseRules, type AutodecideSignals } from './badge-autodecide-rules';

// The auto-decision rules without a database (MOD-06-WRK-01, P-0418, TRX-230, GAP-MOD06-26).

const clean: AutodecideSignals = {
  livenessPassed: true,
  livenessInReview: false,
  maxFaceLinkConfidence: null,
  faceLinkToBanned: false,
  fraudFlag: false,
  deviceIntegrity: 'meets_strong',
};
const all = parseRules({
  require_liveness_pass: true,
  max_duplicate_face_confidence: 0.5,
  min_device_integrity: 'meets_device',
})!;

describe('badge.autodecide_rules', () => {
  test('not set, not an object, or no rule set: off (every application to a human)', () => {
    for (const value of [null, undefined, 'x', 3, [], {}, { require_liveness_pass: false }]) {
      expect(parseRules(value)).toBeNull();
    }
    expect(
      parseRules({
        require_liveness_pass: null,
        max_duplicate_face_confidence: null,
        min_device_integrity: null,
      }),
    ).toBeNull();
  });

  test('a malformed value turns the rules off rather than guessing', () => {
    for (const value of [
      { require_liveness_pass: 'yes' },
      { max_duplicate_face_confidence: 1.5 },
      { max_duplicate_face_confidence: -0.1 },
      { max_duplicate_face_confidence: '0.5' },
      { min_device_integrity: 'failed' },
      { min_device_integrity: 'unavailable' },
    ]) {
      expect(parseRules(value)).toBeNull();
    }
  });

  test('each rule alone is read; unset ones stay off', () => {
    expect(parseRules({ require_liveness_pass: true })).toEqual({
      requireLivenessPass: true,
      maxDuplicateFaceConfidence: null,
      minDeviceIntegrity: null,
    });
    expect(parseRules({ max_duplicate_face_confidence: 0 })).toEqual({
      requireLivenessPass: false,
      maxDuplicateFaceConfidence: 0,
      minDeviceIntegrity: null,
    });
    expect(parseRules({ min_device_integrity: 'meets_basic' })?.minDeviceIntegrity).toBe(
      'meets_basic',
    );
  });
});

describe('evaluate', () => {
  test('every set rule passes on clean signals: approved, risk 0', () => {
    expect(evaluate(all, clean)).toEqual({ approve: true, reasons: [], riskScore: 0 });
  });

  test('the two hard stops win over any rule values', () => {
    const lenient = parseRules({ max_duplicate_face_confidence: 1 })!;
    expect(evaluate(lenient, { ...clean, faceLinkToBanned: true }).reasons).toEqual([
      'face_link_banned',
    ]);
    expect(evaluate(lenient, { ...clean, livenessInReview: true }).reasons).toEqual([
      'liveness_manual_review',
    ]);
    expect(evaluate(lenient, { ...clean, fraudFlag: true }).reasons).toEqual(['fraud_flag']);
  });

  test('liveness must have passed when required', () => {
    expect(evaluate(all, { ...clean, livenessPassed: false }).reasons).toEqual([
      'liveness_not_passed',
    ]);
    const noLiveness = parseRules({ min_device_integrity: 'meets_basic' })!;
    expect(evaluate(noLiveness, { ...clean, livenessPassed: false }).approve).toBe(true);
  });

  test('a face link at or above the threshold goes to a human; risk is its confidence', () => {
    expect(evaluate(all, { ...clean, maxFaceLinkConfidence: 0.5 })).toEqual({
      approve: false,
      reasons: ['duplicate_face'],
      riskScore: 0.5,
    });
    expect(evaluate(all, { ...clean, maxFaceLinkConfidence: 0.49 })).toEqual({
      approve: true,
      reasons: [],
      riskScore: 0.49,
    });
  });

  test('device integrity by rank; unknown or unavailable goes to a human', () => {
    expect(evaluate(all, { ...clean, deviceIntegrity: 'meets_device' }).approve).toBe(true);
    expect(evaluate(all, { ...clean, deviceIntegrity: 'meets_basic' }).reasons).toEqual([
      'device_integrity',
    ]);
    expect(evaluate(all, { ...clean, deviceIntegrity: 'failed' }).reasons).toEqual([
      'device_integrity',
    ]);
    expect(evaluate(all, { ...clean, deviceIntegrity: null }).reasons).toEqual(['device_unknown']);
  });
});
