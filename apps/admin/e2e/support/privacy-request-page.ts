import { problem, type FakeConsole } from './console-api';
import { REQUESTS } from './privacy-reads';

// A36's request page (P-1452) on the fake API: the three register rows of `privacy-reads.ts` read
// one by one and changed by the page's writes, as MOD-16-API-02 answers them. PR-2 (web form) has
// no identity yet, so Complete is refused until "Work on it" records it; a Reject of PR-1 is
// refused once with 409 `illegal_state`. PR-2 has two evidence files, one ready.

export const EVIDENCE_READY = '0191a2b3-c4d5-7e6f-8a9b-e1d000000001';
export const EVIDENCE_LINK = 'https://media.test/evidence/one?sig=1';
export const FULL_EMAIL = 'ada@example.test';

/** A request as the fake keeps it: its fields change with each write. */
type Row = Record<string, unknown>;

export const answerRequestPage = (console: FakeConsole) => {
  const rows = new Map<string, Row>(REQUESTS.map((row) => [row.id, { ...row }]));
  let rejectsRefused = 0;
  const at = () => new Date().toISOString();
  for (const id of rows.keys()) {
    const base = `/admin/v1/privacy/requests/${id}`;
    console.answer(`GET ${base}`, () => ({ status: 200, json: rows.get(id) }));
    console.answer(`GET ${base}/evidence`, () => ({
      status: 200,
      json: {
        items:
          rows.get(id)?.public_ref === 'PR-2'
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
            : [],
      },
    }));
    console.answer(`PATCH ${base}`, (body) => {
      const row = rows.get(id)!;
      const patch = body as Record<string, unknown>;
      rows.set(id, {
        ...row,
        ...(patch.status ? { status: patch.status as string } : {}),
        ...(patch.notes ? { notes: patch.notes as string } : {}),
        ...(patch.identity_verified ? { identity_verified_at: at() } : {}),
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
    console.answer(`POST ${base}/evidence/${EVIDENCE_READY}/view`, () => ({
      status: 200,
      json: { url: EVIDENCE_LINK, expires_at: new Date(Date.now() + 300_000).toISOString() },
    }));
  }
};
