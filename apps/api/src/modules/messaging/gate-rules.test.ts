import { describe, expect, test } from 'bun:test';
/**
 * MOD-08 API gate, rules 1–24 (plan §4.3, exit gate §10 "each have a passing test that names the
 * rule"; P-0767, TRX-542): each rule names the tests that prove it, as `path › title` from the
 * repository root. A title must be a plain `test(` in that file, not skipped, `.todo`, `.if` or
 * `.each`. Database and Redis tests run against PostgreSQL 16 and Redis in CI.
 *
 * - `proof`: the tests on this branch.
 * - `pending`: a part of the rule whose proof waits on a named task.
 * - `note`: what a row does not cover, and where that is recorded.
 *
 * Rule 25 (calls) is deferred with calls (GAP-MOD08-50) and is not part of this gate.
 */
interface Row {
  proof: string[];
  pending?: string;
  note?: string;
}
const ACI = 'apps/api/src/modules/messaging/actions.integration.test.ts';
const ACT = 'apps/api/src/modules/messaging/actions.test.ts';
const AUD = 'apps/worker/src/jobs/intro-audio-purge.integration.test.ts';
const CHAT = 'apps/api/src/modules/messaging/chat.test.ts';
const CHI = 'apps/api/src/modules/messaging/chat.integration.test.ts';
const CLO = 'apps/api/src/modules/messaging/close.integration.test.ts';
const CS74 = 'packages/db/src/change-set-0074.test.ts';
const CS79 = 'packages/db/src/change-set-0079.test.ts';
const DBDS = 'packages/db/src/direct-specs.test.ts';
const DBM = 'packages/db/src/messaging.test.ts';
const DEC = 'apps/api/src/modules/messaging/decision.integration.test.ts';
const DSI = 'apps/api/src/modules/messaging/direct-specs.integration.test.ts';
const DSU = 'apps/api/src/modules/messaging/direct-specs.test.ts';
const INT = 'apps/api/src/modules/messaging/intro.integration.test.ts';
const MPI = 'apps/worker/src/jobs/media-process.integration.test.ts';
const MTI = 'apps/worker/src/jobs/media-transcribe.integration.test.ts';
const MEDIA = 'apps/api/src/modules/member-profile/media.test.ts';
const RL = 'apps/api/src/platform/rate-limit/rate-limit.integration.test.ts';
const SEND = 'apps/api/src/modules/messaging/send.integration.test.ts';
const SPAM = 'apps/api/src/modules/messaging/spam-score.test.ts';
const SU = 'apps/api/src/modules/messaging/send.test.ts';

const GATE_RULES: Record<number, Row> = {
  1: {
    proof: [
      `${CLO} › rule 1: a match and a maybe-match both get intro.window_hours; a later change leaves an open window alone`,
      `${CS79} › a decided intro answers already_decided; expired, or waiting past expires_at, answers expired`,
    ],
  },
  2: {
    proof: [
      `${INT} › rule 2: the first open tells the other member once; the timer starts when both are present`,
      `${CS79} › the first open sets the caller’s time once; the timer waits for both to have opened`,
    ],
  },
  3: {
    proof: [
      `${INT} › rule 3 boundaries: text of 1 and of intro.text_max_chars is sent; a voice note of exactly intro.voice_max_seconds is sent, one millisecond more is not; the schema holds 20 s`,
      `${INT} › one text message each, only while live; the second is refused; both see it on open`,
      `${CS74} › a second message from the same sender raises unique_violation (23505)`,
    ],
  },
  4: {
    proof: [
      `${AUD} › MOD-08 rule 4: kept audio survives; unkept audio, its asset and its object in both media buckets are deleted`,
      `${CS74} › delete_after follows intro.audio_retention_days`,
      `${MPI} › P-0804: voice_intro, chat_voice and chat_image are processed with no face check, no slot and no blur; an over-long voice intro is rejected`,
      `${MTI} › P-0804: an intro or chat voice note gets its transcript stored and nothing else: no rule runs here (it is checked at each send), no hit, no answer`,
      `${INT} › P-0804 (rule 14): an intro voice note is checked by its transcript as message_early at every send; blocked, warned, or with no transcript`,
      `${INT} › GAP-MOD08-58 (MOD-08 rule 4) and GAP-MOD08-67: an uploaded voice_intro that media.process has not handled (quarantine or processing, no duration, not moderated) is refused as an intro message, 409 media_not_ready`,
      `${MEDIA} › GAP-MOD08-58 (MOD-08 rule 4): the upload URL is the API’s only writer of media_assets, so an uploaded intro or chat asset exists only as media.process leaves it`,
    ],
    note: 'The Opus encoding itself is the transcoder provider’s (GAP-MOD04-04, the placeholder GAP-MOD04-15), as for voice prompts; media.process stores its rendition as `review`.',
  },
  5: {
    proof: [
      `${DEC} › rule 5: blind: the first keep waits with no frame; both keep opens the conversation and tells both`,
      `${DBM} › MOD-08 rule 5: a recorded decision cannot be changed in place: trg_intro_decisions_final (42501)`,
    ],
  },
  6: {
    proof: [
      `${DEC} › rule 6: one moves on: the match ends for both, with the cooldown both ways`,
      `${DBM} › keep then keep: waiting, then both_keep with the conversation, both rows and the intro kept`,
    ],
  },
  7: {
    proof: [
      `${DEC} › rule 7: a Free member’s keep is saved; after both keep they are offered Premium (403 entitlement)`,
    ],
  },
  8: {
    proof: [
      `${SEND} › rules 8 and 13: the last slot is taken once under a race; a restriction stops new threads, not replies`,
      `${SU} › rule 8: Gold (unlimited) passes no slot limit; attachments go in position order`,
      `${SU} › rules 8 and 11: no chat.full, or an effect without chat.message_effects, is 403 entitlement`,
    ],
  },
  9: {
    proof: [
      `${DEC} › rule 9: Gold past the day’s soft cap of new conversations gets the fair-use notice; Premium never`,
      `${DEC} › rule 9 boundaries: at a cap of 1 the first new conversation of the UTC day has no notice and the second has; yesterday’s do not count; a huge cap never notices; the chat always opens`,
    ],
  },
  10: {
    proof: [
      `${DEC} › skip (rule 10): straight to chat; the skipper takes a slot, the other on first reply; both told`,
      `${DEC} › skip needs chat.skip_intro (403 entitlement) and a free slot (403 conversation_limit); nothing is written`,
    ],
  },
  11: {
    proof: [
      `${SEND} › rule 11: an effect must be an active message_effects row whose min_role the sender meets`,
      `${SU} › rules 8 and 11: no chat.full, or an effect without chat.message_effects, is 403 entitlement`,
    ],
  },
  12: {
    proof: [
      `${ACT} › rule 12: each condition alone stops the frame: not moved, receipts off, a request, a block, not Gold`,
      `${CHAT} › rule 12: a request hides the watermark even from Gold; no participant row is 404 for thread and media`,
      `${CHI} › the watermark: the other member when they send receipts; none in a request, when they do not, or when blocked`,
    ],
  },
  13: {
    proof: [
      `${SEND} › rules 8 and 13: the last slot is taken once under a race; a restriction stops new threads, not replies`,
      `${DSI} › rules 13 and 16: a restricted sender is refused; the week’s 21st Direct Spec is refused, the 20th is not`,
      `${DSU} › each refusal of the function has its answer; a block is a 404, never told`,
    ],
  },
  14: {
    proof: [
      `${SU} › rule 14: block_inline is 422 safety_filter, never sent, with the blocking rules and a hash`,
      `${SU} › rule 14: warn_receiver sends the message warned, flagged with the matched rules`,
      `${SU} › rule 14: below chat.early_message_count a message is an early chat`,
      `${SEND} › the definer’s own guards: another member, a blocked verdict, a kind not sent here`,
    ],
  },
  15: {
    proof: [
      `${SEND} › rule 15: the failure row holds a hash, never the body; a retry counts; a later success resolves it`,
      `${SU} › rule 15: the body is kept as a 32-byte SHA-256; length counts code points`,
      `${DBM} › message_failures keeps no body, only body_hash`,
    ],
  },
  16: {
    proof: [
      `${DSI} › rules 13 and 16: a restricted sender is refused; the week’s 21st Direct Spec is refused, the 20th is not`,
      `${DBDS} › the week’s quota counts this ISO week; abroad, the first 7 days of Gold have their own`,
      `${DSU} › below Gold, a note too long, or a note the filter blocks: refused before anything is written`,
      `${DSU} › Gold sends: the note checked as a dm_note, the limits passed down, the recipient told`,
    ],
  },
  17: {
    proof: [
      `${DEC} › rule 17: skip is 409 when the pair already has a live thread (one per pair)`,
      `${DBDS} › a Direct Spec writes the request, its conversation and both participant rows`,
    ],
  },
  18: {
    proof: [
      `${DSI} › rule 18: the spam signals count my own Direct Specs; a Filtered request keeps its score and can be accepted`,
      `${DSU} › rule 18: a likely-spam Direct Spec is sent Filtered, its score stored, the sender shown pending`,
      `${DSU} › accept: chat.full needed; the slot limit passed; the sender told; the fair-use notice past the cap`,
      `${SPAM} › at the seed no single signal Filters; two strong ones do`,
    ],
  },
  19: {
    proof: [
      `${CLO} › rule 19: unmatch: reports the conversation it closed, once; a stranger is not a participant`,
      `${DBM} › closes the match and its conversation and writes the unmatched cooldown both ways`,
    ],
  },
  20: {
    proof: [
      `${SEND} › rule 20: blocked and not live answer alike; a stranger is not a participant`,
      `${DBM} › true either way round while a block is active; false for another pair and after unblock`,
    ],
  },
  21: {
    proof: [
      `${RL} › MOD-08 rule 21: the seeded message limits, 30 a minute and 1,000 a day per member`,
      `${SU} › rule 21: a limited send is 429 with a failure row; a refusing outage is 503 without one`,
    ],
  },
  22: {
    proof: [
      `${SEND} › rule 22: a repeat returns the original; two at once write one message; a key reused elsewhere is refused`,
      `${SU} › rule 22: a replay returns the original and announces nothing`,
      `${ACI} › rule 22: the same emoji again returns the stored reaction unchanged; another emoji replaces it`,
      `${ACT} › rule 22: a reaction replayed with the same emoji returns the original and announces nothing`,
    ],
  },
  23: {
    proof: [
      `${SEND} › rule 23: a body with a link or markup is stored and shown byte for byte as text, with no link fields`,
    ],
    note: 'Rendering without auto-links is the clients’ (MOD-08-MOB/WEB).',
  },
  24: {
    proof: [
      `${SU} › rule 24: no body reaches a log, on success, a refusal or a failure`,
      `${SU} › rule 24: a store failure is rethrown naming the driver code, never the parameters`,
      `${CHAT} › rule 24: no body, preview or search text reaches a log, on success or failure`,
    ],
  },
};

/** What waits, and on which task: the gate is claimed when this is empty. */
const PENDING: Record<number, string> = {};

const ROOT = new URL('../../../../../', import.meta.url);

/** The titles of a file's plain `test(...)` calls (as in MOD-05's and MOD-09's gate rules). */
const testTitles = async (path: string): Promise<Set<string>> => {
  const source = Bun.file(new URL(path, ROOT).pathname);
  if (!(await source.exists())) return new Set();
  const titles = new Set<string>();
  for (const m of (await source.text()).matchAll(
    /(?<![.\w])test\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1\s*,/g,
  )) {
    titles.add(m[2]!.replace(/\\(.)/g, '$1'));
  }
  return titles;
};

/** Whether a title names `rule`: "rule 9", "rules 2 and 13", "rules 10–11", "rules 9, 10, 13". */
const namesRule = (title: string, rule: number): boolean => {
  for (const m of title.matchAll(/\brules? ([0-9][0-9–, and]*)/g)) {
    for (const part of m[1]!.split(/,|\band\b/)) {
      const [from, to] = part.trim().split('–').map(Number);
      if (from === undefined || Number.isNaN(from)) continue;
      if (rule >= from && rule <= (to ?? from)) return true;
    }
  }
  return false;
};

describe("MOD-08's API gate: rules 1–24", () => {
  test('every rule has exactly one row', () => {
    expect(Object.keys(GATE_RULES).map(Number)).toEqual(
      Array.from({ length: 24 }, (_, i) => i + 1),
    );
  });

  test('every rule has proofs; only the parts named in PENDING wait, each on its task', () => {
    expect(
      Object.entries(GATE_RULES)
        .filter(([, row]) => row.proof.length === 0)
        .map(([rule]) => Number(rule)),
    ).toEqual([]);
    const waiting = Object.fromEntries(
      Object.entries(GATE_RULES)
        .filter(([, row]) => row.pending !== undefined)
        .map(([rule, row]) => [rule, row.pending!.slice(0, 6)]),
    );
    expect(waiting).toEqual(
      Object.fromEntries(Object.entries(PENDING).map(([rule, task]) => [rule, task])),
    );
  });

  test('each proof is a plain, non-skipped test in the named file, and names its rule', async () => {
    const problems: string[] = [];
    for (const [rule, row] of Object.entries(GATE_RULES)) {
      for (const proof of row.proof) {
        const [path, title] = proof.split(' › ');
        if (!path || !title || !(await testTitles(path)).has(title)) {
          problems.push(`rule ${rule}: ${proof}`);
        }
      }
      // The exit gate: "a passing test that names the rule".
      if (!row.proof.some((proof) => namesRule(proof.split(' › ')[1] ?? '', Number(rule)))) {
        problems.push(`rule ${rule}: no proof's title names it`);
      }
    }
    expect(problems).toEqual([]);
  });
});
