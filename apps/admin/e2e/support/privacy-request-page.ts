import { problem, type FakeConsole } from './console-api';
import { REQUESTS } from './privacy-reads';

// A36's request page (P-1452) on the fake API: the three register rows of `privacy-reads.ts` read
// one by one and changed by the page's writes, as MOD-16-API-02 answers them. PR-2 (web form) has
// no identity yet, so Complete is refused until "Work on it" records it; a Reject of PR-1 is
// refused once with 409 `illegal_state`. PR-2 has two evidence files, one ready.
// P-1458: PR-4 (rectify birth_date, in progress, one file on its list) and PR-5 (the same, with no
// evidence listed) and PR-6 (access, naming a member) exist only here; the evidence list follows each PATCH; Start export answers
// 201 (`held` for a request not made in the app without an identity); Rectify answers 202, or 409
// `minor_at_sign_up` for a date in 2015.
// P-1479: upload-url adds a file being checked (ids UPLOADED in turn) and answers a presigned PUT
// to the R2 host with the signed headers; complete moves the file on to processing. The spec
// answers the PUT itself (`page.route`).

export const EVIDENCE_READY = '0191a2b3-c4d5-7e6f-8a9b-e1d000000001';
export const EVIDENCE_LINK = 'https://media.test/evidence/one?sig=1';
export const FULL_EMAIL = 'ada@example.test';
export const RECTIFY_READY = '0191a2b3-c4d5-7e6f-8a9b-f0f100000004';
export const RECTIFY_BLOCKED = '0191a2b3-c4d5-7e6f-8a9b-f0f100000005';
export const ACCESS_REQUEST = '0191a2b3-c4d5-7e6f-8a9b-f0f100000006';
export const RECTIFY_APPROVAL = '0191a2b3-c4d5-7e6f-8a9b-f0f1000000a1';
const RECTIFY_FILE = '0191a2b3-c4d5-7e6f-8a9b-e1d000000004';
export const UPLOADED = [
  '0191a2b3-c4d5-7e6f-8a9b-e1d000000101',
  '0191a2b3-c4d5-7e6f-8a9b-e1d000000102',
];
export const R2_HOST = 'https://acct.r2.cloudflarestorage.com';

/** A request as the fake keeps it: its fields change with each write. */
type Row = Record<string, unknown>;

export const answerRequestPage = (console: FakeConsole) => {
  const rows = new Map<string, Row>(REQUESTS.map((row) => [row.id, { ...row }]));
  const rectifyRow = (id: string, n: number, evidence: number): Row => ({
    ...REQUESTS[0],
    id,
    public_ref: `PR-${n}`,
    kind: 'rectify',
    field: 'birth_date',
    status: 'in_progress',
    evidence_count: evidence,
  });
  rows.set(RECTIFY_READY, rectifyRow(RECTIFY_READY, 4, 1));
  rows.set(RECTIFY_BLOCKED, rectifyRow(RECTIFY_BLOCKED, 5, 0));
  rows.set(ACCESS_REQUEST, {
    ...REQUESTS[0],
    id: ACCESS_REQUEST,
    public_ref: 'PR-6',
    kind: 'access',
  });
  // Each request's files; `listed` follows the PATCH's evidence_media_ids.
  const files = new Map<string, Row[]>();
  let rejectsRefused = 0;
  let uploads = 0;
  const at = () => new Date().toISOString();
  for (const id of rows.keys()) {
    const base = `/admin/v1/privacy/requests/${id}`;
    console.answer(`GET ${base}`, () => ({ status: 200, json: rows.get(id) }));
    const ref = rows.get(id)?.public_ref;
    files.set(
      id,
      ref === 'PR-2'
        ? [
            {
              id: EVIDENCE_READY,
              mime_type: 'application/pdf',
              bytes: 48_000,
              status: 'active',
              listed: true,
              created_at: '2026-12-20T10:00:00.000Z',
              deleted_at: null,
            },
            {
              id: '0191a2b3-c4d5-7e6f-8a9b-e1d000000002',
              mime_type: 'image/jpeg',
              bytes: 900_000,
              status: 'processing',
              listed: false,
              created_at: '2026-12-21T10:00:00.000Z',
              deleted_at: null,
            },
          ]
        : ref === 'PR-4'
          ? [
              {
                id: RECTIFY_FILE,
                mime_type: 'image/jpeg',
                bytes: 120_000,
                status: 'active',
                listed: true,
                created_at: '2026-12-22T10:00:00.000Z',
                deleted_at: null,
              },
            ]
          : [],
    );
    console.answer(`GET ${base}/evidence`, () => ({
      status: 200,
      json: { items: files.get(id) },
    }));
    console.answer(`POST ${base}/export`, () => {
      const row = rows.get(id)!;
      const held = row.source !== 'app' && !row.identity_verified_at;
      return {
        status: 201,
        json: {
          id: '0191a2b3-c4d5-7e6f-8a9b-e0e0000000ff',
          user_id: row.user_id,
          status: held ? 'held' : 'requested',
          requested_on: '2026-12-31',
          requested_at: at(),
          ready_at: null,
          bytes: null,
          link_expires_at: null,
          downloaded_at: null,
          error: null,
          privacy_request_id: id,
          privacy_request_ref: row.public_ref,
        },
      };
    });
    console.answer(`POST ${base}/rectify-birth-date`, (body) =>
      String((body as { birth_date: string }).birth_date).startsWith('2015')
        ? problem(409, 'minor_at_sign_up')
        : {
            status: 202,
            json: {
              approval_id: RECTIFY_APPROVAL,
              status: 'pending',
              expires_at: new Date(Date.now() + 72 * 3_600_000).toISOString(),
            },
          },
    );
    console.answer(`PATCH ${base}`, (body) => {
      const row = rows.get(id)!;
      const patch = body as Record<string, unknown>;
      if (Array.isArray(patch.evidence_media_ids)) {
        const listed = new Set(patch.evidence_media_ids as string[]);
        files.set(
          id,
          (files.get(id) ?? []).map((file) => ({ ...file, listed: listed.has(String(file.id)) })),
        );
      }
      rows.set(id, {
        ...row,
        ...(patch.status ? { status: patch.status as string } : {}),
        ...(patch.notes ? { notes: patch.notes as string } : {}),
        ...(patch.identity_verified ? { identity_verified_at: at() } : {}),
        ...(Array.isArray(patch.evidence_media_ids)
          ? { evidence_count: (patch.evidence_media_ids as string[]).length }
          : {}),
        handled_by: '0191a2b3-c4d5-7e6f-8a9b-aaaaaaaaaaa1',
      });
      return { status: 200, json: rows.get(id) };
    });
    console.answer(`POST ${base}/complete`, () => {
      const row = rows.get(id)!;
      if (row.source !== 'app' && !row.identity_verified_at) return problem(409, 'illegal_state');
      rows.set(id, { ...row, status: 'completed', completed_at: at() });
      return { status: 200, json: rows.get(id) };
    });
    console.answer(`POST ${base}/reject`, (body) => {
      if (rows.get(id)?.public_ref === 'PR-1' && rejectsRefused === 0) {
        rejectsRefused += 1;
        return problem(409, 'illegal_state');
      }
      const reason = (body as { reason: string }).reason;
      rows.set(id, {
        ...rows.get(id)!,
        status: 'rejected',
        rejection_reason: reason,
        completed_at: at(),
      });
      return { status: 200, json: rows.get(id) };
    });
    console.answer(`POST ${base}/withdraw`, () => {
      rows.set(id, { ...rows.get(id)!, status: 'withdrawn', completed_at: at() });
      return { status: 200, json: rows.get(id) };
    });
    console.answer(`POST ${base}/reveal`, () => ({
      status: 200,
      headers: { 'cache-control': 'no-store' },
      json: {
        request_id: id,
        contact_email: FULL_EMAIL,
        reveal_until: new Date(Date.now() + 60_000).toISOString(),
      },
    }));
    console.answer(`POST ${base}/evidence/upload-url`, (body) => {
      const sent = body as { mime_type: string; bytes: number };
      const evidenceId = UPLOADED[uploads++]!;
      files.set(id, [
        ...(files.get(id) ?? []),
        {
          id: evidenceId,
          mime_type: sent.mime_type,
          bytes: sent.bytes,
          status: 'quarantine',
          listed: false,
          created_at: at(),
          deleted_at: null,
        },
      ]);
      return {
        status: 201,
        json: {
          evidence_id: evidenceId,
          url: `${R2_HOST}/quarantine/${evidenceId}?X-Amz-Signature=1`,
          headers: {
            'Content-Type': sent.mime_type,
            'Content-Length': String(sent.bytes),
            'If-None-Match': '*',
          },
          expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
        },
      };
    });
    for (const evidenceId of UPLOADED) {
      console.answer(`POST ${base}/evidence/${evidenceId}/complete`, () => {
        const list = (files.get(id) ?? []).map((file) =>
          file.id === evidenceId ? { ...file, status: 'processing' } : file,
        );
        files.set(id, list);
        return { status: 200, json: list.find((file) => file.id === evidenceId) };
      });
    }
    console.answer(`POST ${base}/evidence/${EVIDENCE_READY}/view`, () => ({
      status: 200,
      json: { url: EVIDENCE_LINK, expires_at: new Date(Date.now() + 300_000).toISOString() },
    }));
  }
};
