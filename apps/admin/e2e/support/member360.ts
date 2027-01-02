import type { FakeConsole } from './console-api';

// A made-up Member 360 for A10 (MOD-05-ADM-02, P-0689): masked values as the API sends them, a
// signed photo and voice note (P-0674), and a reveal that answers the asked field for a window.

export const M360 = '0191a2b3-c4d5-7e6f-8a9b-0c1d2e3f4a5b';
export const GONE = '0191a2b3-c4d5-7e6f-8a9b-999999999999';
export const EMAIL = 'adaeze.okafor@example.test';
export const DEVICE_ID = '0191a2b3-c4d5-7e6f-8a9b-777777777777';
export const MEDIA_ID = '0191a2b3-c4d5-7e6f-8a9b-888888888888';
export const OTHER = '0191a2b3-c4d5-7e6f-8a9b-1111aaaa2222';

const at = '2026-12-01T09:00:00.000Z';
const page = (items: unknown[]) => ({ items, next_cursor: null });

export const header = () => ({
  id: M360,
  nickname: 'Adaeze',
  age: 29,
  city_name: 'Lagos',
  country: 'NG',
  role: 'ACTIVE',
  plan: 'gold',
  status: 'restricted',
  is_verified: true,
  verified_at: at,
  member_since: at,
  last_active_at: '2026-12-17T20:00:00.000Z',
  has_photo: true,
  photo: { url: 'https://variants.test/photo.jpg', url_expires_at: '2099-01-01T00:00:00.000Z' },
  banners: [{ kind: 'restricted', until: '2026-12-25T00:00:00.000Z' }],
  role_drift: null,
});

export const answerMember360 = (console: FakeConsole, reads: string[] = []) => {
  console.answer(`GET /admin/v1/members/${M360}`, () => ({
    status: 200,
    json: {
      header: header(),
      overview: {
        summary: {
          email: 'a***@e***.test',
          first_name: 'A***',
          last_name: 'O***',
          locale: 'en',
          signup_path: 'email',
          onboarding_step: 10,
          onboarding_completed_at: at,
          email_verified_at: at,
        },
        profile_strength: 80,
        entitlements: null,
        restrictions: [],
        open_reports: 1,
        open_cases: 0,
        timeline: [],
        timeline_limit: 10,
      },
    },
  }));
  console.answer(`GET /admin/v1/members/${OTHER}`, () => ({
    status: 200,
    json: {
      header: { ...header(), id: OTHER, nickname: 'Kofi', banners: [] },
      overview: {
        summary: {
          email: 'k***@e***.test',
          first_name: 'K***',
          last_name: 'M***',
          locale: 'en',
          signup_path: 'email',
          onboarding_step: 10,
          onboarding_completed_at: at,
          email_verified_at: at,
        },
        profile_strength: 60,
        entitlements: null,
        restrictions: [],
        open_reports: 0,
        open_cases: 0,
        timeline: [],
        timeline_limit: 10,
      },
    },
  }));
  console.answer(`GET /admin/v1/members/${GONE}`, () => ({
    status: 404,
    json: { reason: 'not_found', status: 404 },
  }));
  console.answer(`GET /admin/v1/members/${M360}/media`, () => {
    reads.push('media');
    return {
      status: 200,
      json: {
        tab: 'media',
        sections: {
          slots: page([
            {
              media_id: MEDIA_ID,
              url: 'https://variants.test/slot.jpg',
              url_expires_at: '2099-01-01T00:00:00.000Z',
              kind: 'photo',
              status: 'active',
              face_match: 'match',
              face_match_score: 0.98,
              face_count: 1,
              moderation_status: 'approved',
              moderation_labels: { nudity: 0.01 },
              colour_filter_detected: false,
              ai_generated_score: 0.01,
              duration_ms: null,
              uploaded_at: at,
              position: 1,
              is_main: true,
              hidden_reason: null,
              hidden_until: null,
            },
          ]),
          history: page([]),
        },
      },
    };
  });
  console.answer(`GET /admin/v1/members/${M360}/prompts`, () => ({
    status: 200,
    json: {
      tab: 'prompts',
      sections: {
        answers: page([
          {
            id: '0191a2b3-c4d5-7e6f-8a9b-aaaaaaaaaaaa',
            prompt_key: 'green_flag',
            prompt_text_key: 'prompt.green_flag',
            position: 1,
            kind: 'voice',
            text_answer: null,
            voice: {
              media_id: MEDIA_ID,
              url: 'https://variants.test/voice.ogg',
              url_expires_at: '2099-01-01T00:00:00.000Z',
              duration_ms: 5000,
              status: 'active',
              moderation_status: 'approved',
            },
            transcript: 'I love long walks',
            moderation_status: 'approved',
            moderation_labels: {},
            created_at: at,
            updated_at: at,
          },
        ]),
        removed: page([]),
      },
    },
  }));
  console.answer(`GET /admin/v1/members/${M360}/devices`, () => ({
    status: 200,
    json: {
      tab: 'devices',
      sections: {
        devices: page([
          { id: DEVICE_ID, platform: 'ios', last_ip: '102.89.*.*', last_seen_at: at },
        ]),
      },
    },
  }));
  console.answer(`POST /admin/v1/members/${M360}/pii/reveal`, (body, state) => {
    const request = body as { fields: string[]; target?: { device_id?: string } };
    const field = request.fields[0]!;
    const value = field === 'email' ? EMAIL : field === 'last_ip' ? '102.89.10.20' : 'x';
    return {
      status: 200,
      json: {
        member_id: M360,
        fields: { [field]: value },
        ...(request.target ? { target: request.target } : {}),
        reveal_until: new Date(Date.now() + state.clockAhead + 300_000).toISOString(),
      },
    };
  });
};

export const RESTRICTION_ID = '0191a2b3-c4d5-7e6f-8a9b-bbbbbbbbbbbb';
export const BAN_APPROVAL = '0191a2b3-c4d5-7e6f-8a9b-cccccccccccc';

/** A11 (P-0690): the member's sanction options (P-0695) and the writes the dialogs send. */
export const answerMemberActions = (console: FakeConsole) => {
  console.answer(`GET /admin/v1/members/${M360}/sanction-options`, () => ({
    status: 200,
    json: {
      reasons: [
        {
          code: 'harassment',
          category: 'harass',
          label_key: 'reason.sanction.harassment',
          member_message_key: 'sanction.harassment',
          is_permanent: false,
          allowed_actions: ['restrict', 'suspend', 'ban'],
          suggestion: { step: { action: 'restrict', duration_hours: 24 }, prior: 0 },
        },
        {
          code: 'minor',
          category: 'minor',
          label_key: 'reason.sanction.minor',
          member_message_key: 'sanction.minor',
          is_permanent: false,
          allowed_actions: ['ban'],
          suggestion: { step: { action: 'ban' }, prior: 0 },
        },
      ],
      durations: { restrict_hours: [24, 168], suspend_days: [7, 30] },
    },
  }));
  console.answer(`POST /admin/v1/members/${M360}/restrictions`, (body) => ({
    status: 200,
    json: {
      id: RESTRICTION_ID,
      member_id: M360,
      kind: 'restricted',
      scope: (body as { scope?: string[] }).scope ?? [],
      reason_code: (body as { reason_code: string }).reason_code,
      member_message_key: 'sanction.harassment',
      starts_at: new Date().toISOString(),
      ends_at: null,
      lifted_at: null,
      lifted_by: null,
      paid_days_credited: 0,
      account_status: 'restricted',
    },
  }));
  console.answer(`POST /admin/v1/members/${M360}/bans`, () => ({
    status: 202,
    json: {
      approval_id: BAN_APPROVAL,
      status: 'pending',
      expires_at: new Date(Date.now() + 72 * 3_600_000).toISOString(),
    },
  }));
  console.answer(`POST /admin/v1/members/${M360}/sessions/revoke`, () => ({
    status: 200,
    json: { revoked: 2 },
  }));
};

export const DUPLICATE_APPROVAL = '0191a2b3-c4d5-7e6f-8a9b-dddddddddddd';

/**
 * Resolve duplicate (P-0696): the safety tab's identity links (one whose other account is shown,
 * one hidden as for an admin without `cases.read`), the other account's sanction options, and
 * what `POST /admin/v1/members/duplicates/resolve` answers.
 */
export const answerDuplicates = (
  console: FakeConsole,
  options: { resolve?: 'sent' | 'illegal_state' | 'not_found'; banRights?: boolean } = {},
) => {
  const { resolve = 'sent', banRights = true } = options;
  console.answer(`GET /admin/v1/members/${M360}/safety`, () => ({
    status: 200,
    json: {
      tab: 'safety',
      sections: {
        identity_links: page([
          {
            id: '0191a2b3-c4d5-7e6f-8a9b-eeeeeeee0001',
            other_user_id: OTHER,
            link_type: 'device',
            confidence: 0.92,
            review_status: 'pending',
            reviewed_by: null,
            reviewed_at: null,
            created_at: at,
          },
          {
            id: '0191a2b3-c4d5-7e6f-8a9b-eeeeeeee0002',
            other_user_id: null,
            link_type: 'payment',
            confidence: 0.5,
            review_status: 'pending',
            reviewed_by: null,
            reviewed_at: null,
            created_at: at,
          },
        ]),
      },
    },
  }));
  if (!banRights) {
    for (const id of [M360, OTHER]) {
      console.answer(`GET /admin/v1/members/${id}/sanction-options`, () => ({
        status: 403,
        json: { reason: 'permission', status: 403, permission: 'users.restrict' },
      }));
    }
  } else {
    console.answer(`GET /admin/v1/members/${OTHER}/sanction-options`, () => ({
      status: 200,
      json: {
        reasons: [
          {
            code: 'ban_evasion',
            category: 'evasion',
            label_key: 'reason.sanction.ban_evasion',
            member_message_key: 'sanction.ban_evasion',
            is_permanent: false,
            allowed_actions: ['ban'],
            suggestion: null,
          },
        ],
        durations: { restrict_hours: [], suspend_days: [] },
      },
    }));
  }
  console.answer('POST /admin/v1/members/duplicates/resolve', () =>
    resolve === 'sent'
      ? {
          status: 202,
          json: {
            approval_id: DUPLICATE_APPROVAL,
            status: 'pending',
            expires_at: new Date(Date.now() + 72 * 3_600_000).toISOString(),
          },
        }
      : resolve === 'illegal_state'
        ? { status: 409, json: { reason: 'illegal_state', status: 409 } }
        : { status: 404, json: { reason: 'not_found', status: 404 } },
  );
};

/**
 * The data-requests tab's deletions (P-1417): one executed with storage objects still pending
 * (P-1406), one executed and complete, one scheduled. No exports or privacy requests.
 */
export const answerDataRequests = (console: FakeConsole) => {
  const deletion = (id: string, status: string, objects_pending: number) => ({
    id,
    status,
    requested_at: at,
    scheduled_for: at,
    cancelled_at: null,
    executed_at: status === 'executed' ? at : null,
    objects_pending,
    detail: null,
  });
  console.answer(`GET /admin/v1/members/${M360}/data-requests`, () => ({
    status: 200,
    json: {
      tab: 'data-requests',
      sections: {
        exports: page([]),
        deletions: page([
          deletion('0191a2b3-c4d5-7e6f-8a9b-dede00000001', 'executed', 2),
          deletion('0191a2b3-c4d5-7e6f-8a9b-dede00000002', 'executed', 0),
          deletion('0191a2b3-c4d5-7e6f-8a9b-dede00000003', 'scheduled', 0),
        ]),
        privacy_requests: page([]),
      },
    },
  }));
};

/**
 * The consents tab (P-1453, ruling R6): a location consent granted then withdrawn, as the member's
 * own routes write it; address and user agent masked as the API sends them.
 */
export const answerConsents = (console: FakeConsole) => {
  const when = (minutes: number) => new Date(Date.parse(at) - minutes * 60_000).toISOString();
  console.answer(`GET /admin/v1/members/${M360}/consents`, () => ({
    status: 200,
    json: {
      tab: 'consents',
      sections: {
        current: page([
          { kind: 'location', action: 'withdrawn', version: '1.0', document: null, created_at: at },
        ]),
        history: page(
          (['withdrawn', 'granted'] as const).map((action, n) => ({
            id: `0191a2b3-c4d5-7e6f-8a9b-c0c5e000000${n + 1}`,
            kind: 'location',
            action,
            version: '1.0',
            document: null,
            screen_code: 'C6',
            ip: '102.89.*.*',
            user_agent: 'Mozilla/5.0 (…)',
            created_at: when(n * 60),
          })),
        ),
      },
    },
  }));
};

/** The data-requests tab with nothing in it (P-1453): every section empty. */
export const answerNoDataRequests = (console: FakeConsole) => {
  console.answer(`GET /admin/v1/members/${M360}/data-requests`, () => ({
    status: 200,
    json: {
      tab: 'data-requests',
      sections: { exports: page([]), deletions: page([]), privacy_requests: page([]) },
    },
  }));
};

/**
 * P-1464 (TRX-1239): the data-requests tab as a holder of `privacy.legal_holds` reads it, with the
 * holds covering the member: a released one on a conversation they are in, a live one on a report,
 * one on the member waiting for approval. Without the permission the API leaves the section out.
 */
export const HOLD_REFS = ['LH-012', 'LH-011', 'LH-010'] as const;
export const answerLegalHoldsSection = (console: FakeConsole) => {
  const hold = (n: number, scope_kind: string, status: string, released: boolean) => ({
    id: `0191a2b3-c4d5-7e6f-8a9b-10d00000000${n}`,
    public_ref: HOLD_REFS[n - 1],
    scope_kind,
    status,
    placed_at: at,
    review_at: '2027-04-01T00:00:00.000Z',
    released_at: released ? at : null,
  });
  console.answer(`GET /admin/v1/members/${M360}/data-requests`, () => ({
    status: 200,
    json: {
      tab: 'data-requests',
      sections: {
        exports: page([]),
        deletions: page([]),
        privacy_requests: page([]),
        legal_holds: page([
          hold(1, 'conversation', 'released', true),
          hold(2, 'report', 'live', false),
          hold(3, 'user', 'pending_approval', false),
        ]),
      },
    },
  }));
};
