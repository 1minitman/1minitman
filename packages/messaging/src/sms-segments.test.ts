import { describe, expect, test } from 'bun:test';
import { smsSegments } from './sms-segments';

describe('smsSegments', () => {
  test('GSM-7: 160 characters in one segment, then 153 per segment', () => {
    expect(smsSegments('')).toEqual({ encoding: 'gsm7', segments: 0 });
    expect(smsSegments('a'.repeat(160))).toEqual({ encoding: 'gsm7', segments: 1 });
    expect(smsSegments('a'.repeat(161))).toEqual({ encoding: 'gsm7', segments: 2 });
    expect(smsSegments('a'.repeat(306))).toEqual({ encoding: 'gsm7', segments: 2 });
    expect(smsSegments('a'.repeat(307))).toEqual({ encoding: 'gsm7', segments: 3 });
  });

  test('an extension character takes two septets', () => {
    expect(smsSegments('€'.repeat(80))).toEqual({ encoding: 'gsm7', segments: 1 });
    expect(smsSegments(`${'€'.repeat(80)}a`)).toEqual({ encoding: 'gsm7', segments: 2 });
    expect(smsSegments('Your code is {123}. £5 [ok]')).toEqual({ encoding: 'gsm7', segments: 1 });
  });

  test('any other character makes the text UCS-2: 70, then 67 per segment', () => {
    expect(smsSegments(`${'a'.repeat(69)}ŋ`)).toEqual({ encoding: 'ucs2', segments: 1 });
    expect(smsSegments(`${'a'.repeat(70)}ŋ`)).toEqual({ encoding: 'ucs2', segments: 2 });
    expect(smsSegments('ŋ'.repeat(134))).toEqual({ encoding: 'ucs2', segments: 2 });
    expect(smsSegments('ŋ'.repeat(135))).toEqual({ encoding: 'ucs2', segments: 3 });
  });

  test('UCS-2 counts UTF-16 units, so an emoji counts twice', () => {
    expect(smsSegments('🙂'.repeat(35))).toEqual({ encoding: 'ucs2', segments: 1 });
    expect(smsSegments('🙂'.repeat(36))).toEqual({ encoding: 'ucs2', segments: 2 });
  });
});
