import { matchRules, type AbuseRule, type AbuseRuleMatch } from './abuse-rules';

// What a voice prompt's transcript decides (MOD-04-WRK-02, rule 15; TRX-207). Pure.

export type PromptModeration = 'pending' | 'approved' | 'flagged' | 'rejected';

export interface TranscriptDecision {
  /** The status to write; `null` leaves the stored one as it is. */
  status: PromptModeration | null;
  matches: AbuseRuleMatch[];
  /** Merged into `moderation_labels` (keys only, never the matched text). */
  labels: Record<string, unknown>;
}

/**
 * - No transcript: nothing changes; the answer stays as it is (`pending` waits for a person).
 * - Any text rule matches: `flagged`, for the A13 queue, with the rule keys as labels. A transcript
 *   never rejects on its own: speech-to-text is noisy, so a person decides.
 * - Clean: `approved`, but only from `pending`; a status a person or another check set is kept.
 */
export const decideTranscript = (
  transcript: string | null,
  current: PromptModeration,
  rules: readonly AbuseRule[],
  onBadPattern?: (rule: AbuseRule) => void,
): TranscriptDecision => {
  if (transcript === null || transcript.trim().length === 0) {
    return { status: null, matches: [], labels: {} };
  }
  const matches = matchRules(rules, transcript, onBadPattern);
  if (matches.length > 0) {
    return {
      status: current === 'rejected' ? null : 'flagged',
      matches,
      labels: { transcript_rules: [...new Set(matches.map((match) => match.key))] },
    };
  }
  return { status: current === 'pending' ? 'approved' : null, matches: [], labels: {} };
};
