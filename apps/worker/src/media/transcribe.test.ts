import { describe, expect, test } from 'bun:test';
import type { AbuseRule } from './abuse-rules';
import { PLACEHOLDER_TRANSCRIPT, placeholderTranscriber } from './transcriber';
import { decideTranscript } from './transcript-moderation';

const request = {
  source: {
    target: {
      endpoint: 'https://r2.example.test',
      credentials: { accessKeyId: 'x', secretAccessKey: 'y', region: 'auto' },
      bucket: 'originals',
    },
    key: 'voice/a.opus',
  },
  mimeType: 'audio/ogg',
  durationMs: 4000,
  languageHint: 'en',
};

describe('placeholderTranscriber (GAP-MOD04-14)', () => {
  test('returns the fixed transcript in local and test', async () => {
    for (const env of ['local', 'test']) {
      expect(await placeholderTranscriber(env).transcribe(request)).toEqual({
        text: PLACEHOLDER_TRANSCRIPT,
        language: null,
      });
    }
  });

  test('returns null in staging and production, so no voice answer is approved', async () => {
    for (const env of ['staging', 'production']) {
      expect(await placeholderTranscriber(env).transcribe(request)).toBeNull();
    }
  });
});

const rules: AbuseRule[] = [
  {
    id: 'r1',
    key: 'contact_details',
    kind: 'keyword',
    pattern: 'whatsapp',
    action: 'block_inline',
  },
  { id: 'r2', key: 'contact_details_digits', kind: 'regex', pattern: '\\d{7,}', action: 'flag' },
];

describe('decideTranscript (rule 15, TRX-207)', () => {
  test('no transcript changes nothing', () => {
    expect(decideTranscript(null, 'pending', rules)).toEqual({
      status: null,
      matches: [],
      labels: {},
    });
    expect(decideTranscript('   ', 'pending', rules).status).toBeNull();
  });

  test('a match flags, never rejects, and labels by rule key only', () => {
    const decision = decideTranscript('my whatsapp is 08012345678', 'pending', rules);
    expect(decision.status).toBe('flagged');
    expect(decision.matches.map((m) => m.key)).toEqual([
      'contact_details',
      'contact_details_digits',
    ]);
    expect(decision.labels).toEqual({
      transcript_rules: ['contact_details', 'contact_details_digits'],
    });
    expect(decideTranscript('whatsapp', 'approved', rules).status).toBe('flagged');
    expect(decideTranscript('whatsapp', 'rejected', rules).status).toBeNull();
  });

  test('clean text approves only from pending', () => {
    expect(decideTranscript('I love jollof', 'pending', rules).status).toBe('approved');
    expect(decideTranscript('I love jollof', 'flagged', rules).status).toBeNull();
    expect(decideTranscript('I love jollof', 'rejected', rules).status).toBeNull();
  });

  test('a bad pattern is reported and skipped', () => {
    const bad: string[] = [];
    decideTranscript('text', 'pending', [{ ...rules[1]!, key: 'broken', pattern: '(' }], (r) =>
      bad.push(r.key),
    );
    expect(bad).toEqual(['broken']);
  });
});
