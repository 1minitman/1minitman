import type { Page } from '@playwright/test';
import { ADMIN_ID, problem, type FakeConsole } from './console-api';

// A13 media and prompt moderation (P-0891) on the fake API: a photo labelled nudity, a photo with
// a colour filter, a photo waiting on a manual face review (in both queues), a voice prompt, a
// clip still processing and one claimed by another reviewer; a text answer and a voice answer
// whose recording is outside the reviewer's scope (404, GAP-MOD04-54). The media reject catalogue
// is the API's. Concrete paths per media, so the shared fake stays as it is. Previews are a 1x1
// picture served for the fake media host.

export const NUDITY = '0191a2b3-c4d5-7e6f-8a9b-c10000000001';
export const FILTERED = '0191a2b3-c4d5-7e6f-8a9b-c10000000002';
export const MANUAL = '0191a2b3-c4d5-7e6f-8a9b-c10000000003';
export const VOICE = '0191a2b3-c4d5-7e6f-8a9b-c10000000004';
export const PROCESSING = '0191a2b3-c4d5-7e6f-8a9b-c10000000005';
export const HELD = '0191a2b3-c4d5-7e6f-8a9b-c10000000006';
export const GONE = '0191a2b3-c4d5-7e6f-8a9b-c10000000099';
export const TEXT_ANSWER = '0191a2b3-c4d5-7e6f-8a9b-c20000000001';
export const VOICE_ANSWER = '0191a2b3-c4d5-7e6f-8a9b-c20000000002';
export const VOICE_ANSWER_MEDIA = '0191a2b3-c4d5-7e6f-8a9b-c20000000003';
const OTHER_ADMIN = '0191a2b3-c4d5-7e6f-8a9b-c30000000001';
const MEMBER = '0191a2b3-c4d5-7e6f-8a9b-c40000000001';

const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
const id = (n: number) => `0191a2b3-c4d5-7e6f-8a9b-c5${String(n).padStart(10, '0')}`;

export const REJECT_REASONS = [
  ['contact_details_in_image', 'reason.media_reject.contact_details_in_image', 1],
  ['nudity', 'reason.media_reject.nudity', 2],
  ['not_you', 'reason.media_reject.not_you', 3],
  ['colour_filter', 'reason.media_reject.colour_filter', 4],
  ['other_person_main', 'reason.media_reject.other_person_main', 5],
].map(([code, label_key, sort]) => ({
  code,
  label_key,
  member_message_key: `media.reject.${String(code)}`,
  sort,
}));

type Case = {
  case_id: string;
  kind: 'media_review' | 'face_mismatch_review';
  status: string;
  priority: number;
  sla_due_at: string;
  claimed_by: string | null;
  claimed_at: string | null;
  escalated_at: string | null;
};

type Media = {
  media_id: string;
  media_kind: string;
  mime_type: string;
  status: string;
  moderation_status: string;
  moderation_labels: Record<string, unknown>;
  face_match: string;
  face_match_score: number | null;
  ai_generated_score: number | null;
  colour_filter_detected: boolean;
  duration_ms: number | null;
  member: { user_id: string | null; nickname: string | null; country: string | null };
  uploaded_at: string;
  processed: boolean;
  cases: Case[];
  actions: Record<string, unknown>[];
};

let caseNumber = 0;
const caseOf = (kind: Case['kind'], over: Partial<Case> = {}): Case => ({
  case_id: id((caseNumber += 1)),
  kind,
  status: 'queued',
  priority: 3,
  sla_due_at: at(120),
  claimed_by: null,
  claimed_at: null,
  escalated_at: null,
  ...over,
});

const make = (over: Partial<Media> & Pick<Media, 'media_id'>): Media => ({
  media_kind: 'photo',
  mime_type: 'image/jpeg',
  status: 'processing',
  moderation_status: 'flagged',
  moderation_labels: {},
  face_match: 'match',
  face_match_score: 0.97,
  ai_generated_score: 0.04,
  colour_filter_detected: false,
  duration_ms: null,
  member: { user_id: MEMBER, nickname: 'Amaka', country: 'NG' },
  uploaded_at: at(-90),
  processed: true,
  cases: [caseOf('media_review')],
  actions: [],
  ...over,
});

const preview = (media: Media) =>
  media.processed
    ? { url: `https://media.example.test/${media.media_id}.jpg`, expires_at: at(5) }
    : null;

const queueItem = (media: Media, open: Case) => {
  const link = preview(media);
  const { processed: _processed, cases: _cases, actions: _actions, ...fields } = media;
  return {
    type: 'media' as const,
    case_id: open.case_id,
    kind: open.kind,
    case_status: open.status,
    priority: open.priority,
    sla_due_at: open.sla_due_at,
    claimed_by: open.claimed_by,
    claimed_at: open.claimed_at,
    escalated_at: open.escalated_at,
    ...fields,
    preview_url: link?.url ?? null,
    preview_expires_at: link?.expires_at ?? null,
  };
};

const detailOf = (media: Media) => {
  const link = preview(media);
  const { processed: _processed, ...fields } = media;
  return {
    ...fields,
    preview: link
      ? { url: link.url, mime_type: media.mime_type, expires_at: link.expires_at }
      : null,
  };
};

/** A 1x1 transparent PNG for every fake preview link. */
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

export const servePreviews = (page: Page) =>
  page.route('https://media.example.test/**', (route) =>
    route.fulfill({ status: 200, contentType: 'image/png', body: PIXEL }),
  );

/**
 * `pageSize`: the queue answers that many items a page, with a `next_cursor` (P-1238). A cursor
 * belongs to the tab it was read on: sent with another tab's query, it is refused (422), as an API
 * refuses a cursor that is not its own. Without it every item comes on one page.
 */
export const answerMediaModeration = (console: FakeConsole, paging: { pageSize?: number } = {}) => {
  const media: Media[] = [
    make({
      media_id: NUDITY,
      moderation_labels: { nudity: 0.92, text: 0.1 },
      uploaded_at: at(-300),
    }),
    make({ media_id: FILTERED, colour_filter_detected: true, uploaded_at: at(-200) }),
    make({
      media_id: MANUAL,
      face_match: 'manual_review',
      face_match_score: 0.61,
      cases: [caseOf('media_review'), caseOf('face_mismatch_review')],
      uploaded_at: at(-150),
    }),
    make({
      media_id: VOICE,
      media_kind: 'voice_prompt',
      mime_type: 'audio/ogg',
      face_match: 'not_required',
      face_match_score: null,
      duration_ms: 8000,
      uploaded_at: at(-120),
    }),
    make({
      media_id: PROCESSING,
      media_kind: 'clip',
      mime_type: 'video/mp4',
      face_match: 'pending',
      face_match_score: null,
      processed: false,
      uploaded_at: at(-60),
    }),
    make({
      media_id: HELD,
      cases: [
        caseOf('media_review', { status: 'claimed', claimed_by: OTHER_ADMIN, claimed_at: at(-5) }),
      ],
      member: { user_id: MEMBER, nickname: 'Bisi', country: 'GH' },
      uploaded_at: at(-30),
    }),
  ];
  const prompts = [
    {
      type: 'prompt' as const,
      answer_id: TEXT_ANSWER,
      prompt_id: 3,
      prompt_key: 'prompt.weekend',
      kind: 'text' as const,
      text: 'Call me on 0803 000 0000',
      transcript: null,
      media_id: null,
      moderation_status: 'flagged',
      moderation_labels: { contact_details: 0.88 },
      member: { user_id: MEMBER, nickname: 'Amaka', country: 'NG' },
      updated_at: at(-40),
    },
    {
      type: 'prompt' as const,
      answer_id: VOICE_ANSWER,
      prompt_id: 5,
      prompt_key: 'prompt.voice_hello',
      kind: 'voice' as const,
      text: null,
      transcript: 'Hello, I love long walks by the lagoon.',
      media_id: VOICE_ANSWER_MEDIA,
      moderation_status: 'pending',
      moderation_labels: {},
      member: { user_id: MEMBER, nickname: 'Amaka', country: 'NG' },
      updated_at: at(-20),
    },
  ];
  const state = {
    /** The production refusal of a prompt removal (GAP-MOD04-12). */
    promptRemovalRefused: false,
  };
  const openCases = (item: Media) =>
    item.cases.filter((c) => c.status === 'queued' || c.status === 'claimed');
  const find = (path: string) => media.find((item) => path.includes(item.media_id));
  const heldByOther = (item: Media) =>
    openCases(item).some((c) => c.status === 'claimed' && c.claimed_by !== ADMIN_ID);

  console.answer('GET /admin/v1/media/reject-reasons', () => ({
    status: 200,
    json: { items: REJECT_REASONS },
  }));

  console.answer('GET /admin/v1/media/queue', (_body, _state, _path, query) => {
    const tab = query.get('tab') ?? 'media';
    const page = (items: unknown[]) => {
      const size = paging.pageSize ?? items.length;
      const cursor = query.get('cursor');
      const [owner, at] = cursor ? cursor.split(':') : [tab, '0'];
      if (owner !== tab) return problem(422, 'validation');
      const start = Number(at);
      const more = start + size < items.length;
      return {
        status: 200,
        json: {
          items: items.slice(start, start + size),
          next_cursor: more ? `${tab}:${start + size}` : null,
          prev_cursor: null,
          has_more: more,
        },
      };
    };
    if (tab === 'group_avatars') return page([]);
    if (tab === 'prompts') {
      // As the API (P-0985): a prompt has no face, so the filter is refused there.
      if (query.get('face_match')) return problem(422, 'validation');
      return page(prompts.filter((item) => item.moderation_status !== 'approved'));
    }
    const from = query.get('uploaded_from');
    const to = query.get('uploaded_to');
    const kind = tab === 'face_match' ? 'face_mismatch_review' : 'media_review';
    const items = media
      .filter((item) => !query.get('kind') || item.media_kind === query.get('kind'))
      .filter((item) => !query.get('country') || item.member.country === query.get('country'))
      .filter((item) => !query.get('label') || query.get('label')! in item.moderation_labels)
      .filter((item) => !query.get('face_match') || item.face_match === query.get('face_match'))
      .filter((item) => !from || item.uploaded_at.slice(0, 10) >= from)
      .filter((item) => !to || item.uploaded_at.slice(0, 10) <= to)
      .flatMap((item) =>
        openCases(item)
          .filter((c) => c.kind === kind)
          .map((c) => queueItem(item, c)),
      )
      .sort((a, b) => a.uploaded_at.localeCompare(b.uploaded_at));
    return page(items);
  });

  const decideOne = (item: Media, body: Record<string, string>) => {
    if (item.status === 'deleted') return problem(409, 'illegal_state');
    if (openCases(item).length === 0) return problem(409, 'illegal_state');
    if (heldByOther(item)) return problem(409, 'already_claimed');
    const face = body.face_match ?? item.face_match;
    if (body.decision === 'approve') {
      if (item.face_match === 'manual_review' && !body.face_match) {
        return problem(422, 'validation', { errors: [{ path: 'face_match', code: 'required' }] });
      }
      if (face === 'no_match' || (item.media_kind === 'photo' && item.colour_filter_detected)) {
        return problem(409, 'illegal_state');
      }
      Object.assign(item, { status: 'active', moderation_status: 'approved', face_match: face });
    } else if (body.decision === 'reject') {
      if (!body.reason_code) {
        return problem(422, 'validation', { errors: [{ path: 'reason_code', code: 'required' }] });
      }
      Object.assign(item, { status: 'rejected', moderation_status: 'rejected' });
    } else if (body.decision === 'hide') {
      item.status = 'hidden';
    }
    for (const c of openCases(item)) {
      if (body.decision === 'escalate') Object.assign(c, { status: 'queued', escalated_at: at(0) });
      else c.status = 'decided';
    }
    return null;
  };

  for (const item of [...media.map((m) => m.media_id), GONE, VOICE_ANSWER_MEDIA]) {
    console.answer(`GET /admin/v1/media/${item}`, (_body, _fake, path) => {
      const found = find(path);
      return found ? { status: 200, json: detailOf(found) } : problem(404, 'not_found');
    });
    console.answer(`POST /admin/v1/media/${item}/claim`, (_body, _fake, path) => {
      const found = find(path);
      if (!found) return problem(404, 'not_found');
      if (!found.processed) return problem(409, 'media_not_ready');
      if (heldByOther(found)) return problem(409, 'already_claimed');
      for (const c of openCases(found)) {
        Object.assign(c, { status: 'claimed', claimed_by: ADMIN_ID, claimed_at: at(0) });
      }
      return { status: 200, json: { media_id: found.media_id, cases: found.cases } };
    });
    console.answer(`POST /admin/v1/media/${item}/release`, (_body, _fake, path) => {
      const found = find(path);
      if (!found) return problem(404, 'not_found');
      for (const c of openCases(found)) {
        if (c.claimed_by === ADMIN_ID) Object.assign(c, { status: 'queued', claimed_by: null });
      }
      return { status: 200, json: { media_id: found.media_id, cases: found.cases } };
    });
    console.answer(`POST /admin/v1/media/${item}/decide`, (body, _fake, path) => {
      const found = find(path);
      if (!found) return problem(404, 'not_found');
      const refused = decideOne(found, body as Record<string, string>);
      if (refused) return refused;
      return {
        status: 200,
        json: {
          media_id: found.media_id,
          status: found.status,
          moderation_status: found.moderation_status,
          face_match: found.face_match,
          cases: found.cases,
        },
      };
    });
  }

  console.answer('POST /admin/v1/media/bulk-decide', (body) => {
    const sent = body as { decision: string; media_ids: string[]; reason_code?: string };
    const chosen = sent.media_ids.map((mediaId) => media.find((m) => m.media_id === mediaId));
    if (chosen.some((m) => !m)) return problem(404, 'not_found');
    if (chosen.some((m) => m!.media_kind.includes('voice'))) {
      return problem(422, 'validation', { errors: [{ path: 'media_ids', code: 'not_allowed' }] });
    }
    // All or nothing, as the API's one transaction.
    const copy = structuredClone(chosen);
    for (const m of chosen) {
      const refused = decideOne(m!, {
        decision: sent.decision,
        ...(sent.reason_code ? { reason_code: sent.reason_code } : {}),
      });
      if (refused) {
        chosen.forEach((target, index) => Object.assign(target!, copy[index]));
        return refused;
      }
    }
    return { status: 200, json: { decided: chosen.length, media_ids: sent.media_ids } };
  });

  for (const answer of prompts) {
    console.answer(`POST /admin/v1/prompts/${answer.answer_id}/decide`, (body) => {
      const sent = body as { decision: string };
      if (sent.decision === 'remove' && state.promptRemovalRefused) {
        return problem(409, 'illegal_state');
      }
      answer.moderation_status = sent.decision === 'approve' ? 'approved' : 'rejected';
      return {
        status: 200,
        json: {
          answer_id: answer.answer_id,
          moderation_status: answer.moderation_status,
          removed_at: sent.decision === 'remove' ? at(0) : null,
        },
      };
    });
  }
  return { media, prompts, state };
};
