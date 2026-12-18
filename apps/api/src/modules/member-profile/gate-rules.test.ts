import { describe, expect, test } from 'bun:test';

/**
 * MOD-04 API gate, rules 1–21 (plan §4.3; P-0633): each rule names the tests that prove
 * it, as `path › title` from the repository root. A title must be a plain `test(` in that file,
 * not skipped, `.todo`, `.if` or `.each`. Database tests run against PostgreSQL 16 in CI.
 *
 * - `proof`: the tests on develop.
 * - `deferred`: a part no MOD-04 task builds, with where it is recorded.
 *
 * The gate's other items (plan §8) are proved elsewhere: every §4.1 endpoint is requested by a
 * test (`apps/api/src/surfaces/contract-freeze.test.ts` (c)), the documents equal the committed
 * files (same file, (b)), the media pipeline with fixtures (`apps/worker/src/jobs/
 * media-process.integration.test.ts`), each moderation write's audit action
 * (`apps/api/src/modules/admin-access/audit-contract.test.ts`) and a stale claim's release
 * (`apps/worker/src/jobs/cases-release-stale.integration.test.ts`). The gate entry records the
 * process items (every task merged, `pnpm check`, the seeds) with CI's evidence.
 */
interface Row {
  proof: string[];
  deferred?: string;
}

const GATE_RULES: Record<number, Row> = {
  1: {
    proof: [
      'apps/api/src/modules/member-profile/profile.test.ts › writes the fields, moves the version on, recomputes strength and sends the new ETag (rule 1)',
      'apps/api/src/modules/member-profile/profile.test.ts › a stale, weak or non-version If-Match is 412 and changes nothing',
      'apps/api/src/modules/member-profile/profile.test.ts › of two writers with the same version, one wins and the other is 412',
      'apps/api/src/modules/member-profile/profile.integration.test.ts › a stale version is 412 and changes nothing',
    ],
  },
  2: {
    proof: [
      'apps/api/src/modules/member-identity/member-setup.test.ts › length, contact details and abuse rules are 422 on nickname',
      'apps/api/src/modules/member-identity/member-setup.test.ts › blocked names: reserved, then contact details, then any other rule',
      'apps/api/src/modules/member-identity/member-setup.test.ts › an active member changes once per cooldown',
      'apps/api/src/modules/member-identity/member-setup.test.ts › a name another member holds is unavailable, case ignored',
      'apps/api/src/modules/member-identity/member-setup.integration.test.ts › a nickname change is held for the hold days; another member cannot take it',
      'packages/db/src/schema/profile-models.test.ts › profiles: a nickname with five or more digits is refused (ck_profiles_nickname_contact)',
    ],
  },
  3: {
    proof: [
      'apps/api/src/modules/member-profile/profile.test.ts › bio, job title and employer pass the contact-detail filter (rule 3)',
      'apps/api/src/modules/member-profile/profile.integration.test.ts › the seeded contact-details rule refuses a phone number in the bio and an @handle in the job title (rule 3)',
      'apps/api/src/modules/profile-prompts/prompts.integration.test.ts › contact details are refused and the hit recorded; the text and slot are bounded',
    ],
  },
  4: {
    proof: [
      'apps/api/src/modules/member-profile/preferences.test.ts › a sensitive set needs its consent; clearing it and "prefer not to say" do not (rule 4)',
      'apps/api/src/modules/member-profile/preferences.integration.test.ts › a sensitive answer needs a current consent: a later withdrawal refuses it (rule 4)',
      'apps/api/src/modules/member-administration/member-360.integration.test.ts › rule 5: no 03a answer carries a sensitive value, the location, a face template, a liveness reference, a password hash or a whole push token',
      'apps/api/src/modules/discovery/deck.test.ts › a sensitive key is dropped unless both members consent now; others pass',
    ],
  },
  5: {
    proof: [
      'apps/api/src/modules/member-profile/profile.test.ts › field rules: at most 6 distinct known languages, bounds, known industry, no unknown keys (rule 5)',
      'apps/api/src/modules/member-profile/profile.test.ts › an empty language list is accepted ("prefer not to say")',
      'apps/api/src/modules/member-profile/profile.integration.test.ts › unknown languages and industries are 422; at most 6 languages hold in the table',
      'packages/db/src/schema/profile-models.test.ts › profile_languages: at most six (trg_profile_languages_max)',
    ],
  },
  6: {
    proof: [
      'apps/api/src/modules/member-profile/media.integration.test.ts › the cap counts slots and open uploads: the next one is 403 entitlement with the upsell (rule 6)',
      'apps/api/src/modules/member-profile/media.integration.test.ts › restore checks the cap again: 403 entitlement when the place was taken',
    ],
  },
  7: {
    proof: [
      'apps/api/src/modules/member-profile/media.integration.test.ts › photos and clips are refused only while biometric consent is withdrawn: none, granted and re-granted upload; withdrawn is 403 consent_missing (rule 7)',
      'apps/worker/src/jobs/media-process.integration.test.ts › with no face template yet, no match is required: the photo can be accepted before the face check',
    ],
  },
  8: {
    proof: [
      'apps/api/src/modules/member-profile/media.integration.test.ts › a photo: a presigned PUT to quarantine that signs the type and size, for the configured life',
      'apps/api/src/modules/member-profile/media.integration.test.ts › quarantine is never served: no read or later write names a key, the bucket or a signed URL',
      'apps/worker/src/jobs/media-process.integration.test.ts › the clean copy goes to originals at its key, the raw upload is deleted, the asset is active',
    ],
  },
  9: {
    proof: [
      'apps/worker/src/media/media.test.ts › a matched, approved photo without a filter is active',
      'apps/worker/src/media/media.test.ts › moderation rejected, or a photo with a colour filter, is rejected and loses its slot',
      'packages/db/src/schema/profile-models.test.ts › media_assets: active only when matched and approved; no active photo with a colour filter',
      'apps/api/src/modules/media-moderation/moderation.integration.test.ts › approve a colour-filtered photo: a readable 409, nothing written',
    ],
  },
  10: {
    proof: [
      'apps/worker/src/media/media.test.ts › a face that does not match loses its slot and waits for a review request (rule 10)',
      'apps/worker/src/jobs/media-process.integration.test.ts › a face that does not match loses its slot and waits (rule 10)',
      'apps/api/src/modules/member-profile/media.integration.test.ts › a mismatch opens one face_mismatch_review case; a second request is 409 already_requested',
      'apps/api/src/modules/member-profile/media.integration.test.ts › media that matched or is still pending is 409 illegal_state; another member’s is 404',
    ],
  },
  11: {
    proof: [
      'apps/api/src/modules/member-profile/media.integration.test.ts › the main photo cannot be deleted, even with other active photos',
      'apps/api/src/modules/member-profile/media.integration.test.ts › another photo first while a main exists is 409 main_photo_required',
      'apps/api/src/modules/member-profile/media.integration.test.ts › the photo takes slot 1 as main; the old main takes its place',
      'packages/db/src/schema/profile-models.test.ts › profile_media: the main photo is a photo in slot 1, shown; slots are one per kind',
    ],
  },
  12: {
    proof: [
      'apps/api/src/modules/member-profile/media.integration.test.ts › delete soft-deletes, closes the positions up and answers the undo window; again, the same',
      'apps/api/src/modules/member-profile/media.integration.test.ts › restore inside the window puts the slot back at the end of its kind',
      'apps/api/src/modules/member-profile/media.integration.test.ts › restore after the window is 410 window_closed',
      'apps/worker/src/media/purge.integration.test.ts › a soft-deleted asset past purge_after leaves R2 (upload and every rendition) and the database; one not yet due stays',
    ],
  },
  13: {
    proof: [
      'apps/worker/src/media/media.test.ts › over the length limit is rejected; config cannot raise the schema ceilings',
      'apps/worker/src/jobs/media-process.integration.test.ts › a clip over its limit is rejected and loses its slot (rule 13)',
      'apps/api/src/modules/profile-prompts/application/prompts.test.ts › a voice note longer than intro.voice_max_seconds is refused; the schema caps it at 20 s',
      'packages/db/src/schema/profile-models.test.ts › media_assets: active only when matched and approved; no active photo with a colour filter',
    ],
  },
  14: {
    proof: [
      'apps/api/src/modules/profile-prompts/prompts.integration.test.ts › a text answer fills a slot, can be replaced, and is counted (rule 14)',
      'apps/api/src/modules/profile-prompts/prompts.integration.test.ts › one prompt per member: the same prompt in another slot is 409',
      'apps/api/src/modules/profile-prompts/application/prompts.test.ts › a prompt taking only voice refuses text, and one taking only text refuses voice',
      'packages/db/src/schema/profile-models.test.ts › prompt_answers: three live slots, each prompt once; removed answers free both',
    ],
  },
  15: {
    proof: [
      'apps/worker/src/jobs/media-transcribe.integration.test.ts › a clean transcript is stored on the asset and the answer, approves it, and a retry writes nothing more',
      'apps/worker/src/jobs/media-transcribe.integration.test.ts › a transcript matching a prompt_text rule flags the answer with the rule key and one hit; a retry adds none',
      "apps/api/src/modules/profile-prompts/prompts.integration.test.ts › a voice answer is the member's own ready voice_prompt upload (rules 13, 15)",
      'apps/api/src/modules/profile-prompts/prompts.integration.test.ts › rule 15: a BASIC member records a voice prompt',
    ],
  },
  16: {
    proof: [
      'apps/api/src/modules/media-moderation/moderation.integration.test.ts › approve: a manual face review needs a face decision; then live, slot shown, cases closed (rule 16)',
      'apps/api/src/modules/media-moderation/moderation.test.ts › approve goes live; a manual face review needs match or no match first',
      'apps/api/src/modules/media-moderation/moderation.test.ts › a face decision only where a manual face review waits; deleted media takes none',
    ],
  },
  17: {
    proof: [
      'apps/api/src/modules/media-moderation/moderation.integration.test.ts › reject needs a known media_reject reason; the slot is freed (rule 17)',
      'apps/api/src/modules/media-moderation/moderation.integration.test.ts › rejecting the main photo frees the slot and hides the profile (rules 17, 18)',
      'apps/api/src/modules/media-moderation/moderation.test.ts › reject needs a reason and frees the slot; the member is told (rule 17)',
      'apps/api/src/modules/media-moderation/moderation.test.ts › after a decision: queue counts and the notice; a failed effect is logged',
    ],
    deferred:
      'sending the notice waits for the MOD-11 templates (GAP-MOD04-13, PLACEHOLDER, non-blocking); the notice carries the reason member_message_key from P-0646 (TRX-429)',
  },
  18: {
    proof: [
      'apps/api/src/modules/media-moderation/moderation.integration.test.ts › hide: a main photo hides the profile instead; another photo hides its slot (rule 18)',
      'apps/api/src/modules/media-moderation/moderation.integration.test.ts › a new main photo that passes lifts the main-photo hide (rule 18, TRX-212)',
      'apps/api/src/modules/media-moderation/moderation.test.ts › hide: a main photo hides the profile, another its slot; escalate changes no media (rule 18)',
    ],
  },
  19: {
    proof: [
      'apps/api/src/modules/media-moderation/moderation.integration.test.ts › prompts: approve, or remove with no Undo; refused in production until GAP-MOD04-12 (rule 19)',
      'apps/api/src/modules/media-moderation/moderation.test.ts › approve; remove needs a reason, and is refused in production until the reasons exist',
      'apps/api/src/modules/media-moderation/moderation.test.ts › after a decision: queue counts and the notice; a failed effect is logged',
      'apps/api/src/modules/profile-prompts/prompts.integration.test.ts › restore after the window is 410; into a slot answered again is 409; never an admin removal',
    ],
    deferred:
      'prompt removal in production waits for the prompt_remove reason catalogue (GAP-MOD04-12, PLACEHOLDER, non-blocking; GAP-MOD04-07)',
  },
  20: {
    proof: [
      'apps/api/src/modules/media-moderation/moderation.integration.test.ts › bulk: media only, within the limit, one ledger row each and one audit row (rule 20)',
      'apps/api/src/modules/media-moderation/moderation.test.ts › bulk: refused above media.bulk_decide_max, never above 50 (rule 20)',
    ],
  },
  21: {
    proof: [
      "apps/api/src/modules/media-moderation/moderation.integration.test.ts › a decision on someone else's live claim is refused; out of scope is 404 (rule 21)",
      'apps/api/src/modules/media-moderation/moderation.integration.test.ts › detail: the media, its cases, a preview of the reviewed rendition; 404 out of scope',
      'apps/api/src/modules/review-queue/review-queue.test.ts › a list keeps to the admin scopes: global, country, queue, own; city and none see nothing',
    ],
  },
};

const ROOT = new URL('../../../../../', import.meta.url);

/** The titles of a file's plain `test(...)` calls (as in MOD-03's gate rules). */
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

const rulesWhere = (keep: (row: Row) => boolean) =>
  Object.entries(GATE_RULES)
    .filter(([, row]) => keep(row))
    .map(([rule]) => Number(rule));

describe("MOD-04's API gate: rules 1–21", () => {
  test('every rule has exactly one row', () => {
    expect(Object.keys(GATE_RULES).map(Number)).toEqual(
      Array.from({ length: 21 }, (_, i) => i + 1),
    );
  });

  test('every rule has a proof; the deferred parts are exactly those recorded', () => {
    expect(rulesWhere((row) => row.proof.length === 0)).toEqual([]);
    expect(rulesWhere((row) => row.deferred !== undefined)).toEqual([17, 19]);
  });

  test('each proof is a plain, non-skipped test in the named file', async () => {
    const problems: string[] = [];
    for (const [rule, row] of Object.entries(GATE_RULES)) {
      for (const proof of row.proof) {
        const [path, title] = proof.split(' › ');
        if (!path || !title || !(await testTitles(path)).has(title)) {
          problems.push(`rule ${rule}: ${proof}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });
});
