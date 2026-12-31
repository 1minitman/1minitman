import { shareTokenHash } from '@1minitman/db';
import { ProblemError } from '../../../platform/errors';

// LG5, the trusted contact's page (MOD-13-API-06, P-0577; rules 16–19; TRX-362). No login: the
// token is the key and only its SHA-256 is looked up, through `meetup_share_view()` (0142), whose
// row is all that is shown. Unknown, expired, revoked, or superseded by a newer message's token:
// one 404 for all (rule 19). A view is counted by `meetup_share_viewed()`. The token, the member's
// number and the coarse area are never logged (rule 28).

export interface ShareViewRow {
  meetupTitle: string;
  startsAt: string;
  endsAt: string;
  venueName: string;
  venueArea: string | null;
  venueLatitude: number;
  venueLongitude: number;
  /** The partner's `profiles.nickname` (0299); never a legal first name (P-1030). */
  matchNickname: string | null;
  matchVerified: boolean | null;
  alerted: boolean;
  memberPhone: string | null;
  coarseLatitude: number | null;
  coarseLongitude: number | null;
  /**
   * P-1366: the venue's country (the member's when the venue has none), its emergency number (null
   * when none) and whether that is verified.
   */
  emergencyCountry: string | null;
  emergencyNumber: string | null;
  emergencyNumberVerified: boolean;
}

export interface ShareStore {
  view(tokenHash: Buffer): Promise<ShareViewRow | null>;
  /** Counts one view of a share the view shows; false when it shows nothing. */
  viewed(tokenHash: Buffer): Promise<boolean>;
}

export const sharePageView = (r: ShareViewRow) => ({
  kind: r.alerted ? ('missed_checkin' as const) : ('date_shared' as const),
  meetup: { title: r.meetupTitle, starts_at: r.startsAt, ends_at: r.endsAt },
  venue: {
    name: r.venueName,
    area: r.venueArea,
    location: { latitude: r.venueLatitude, longitude: r.venueLongitude },
  },
  // P-1030: `first_name` is kept in the contract and always null.
  match: { nickname: r.matchNickname, first_name: null, verified: r.matchVerified },
  member_phone: r.memberPhone,
  coarse_area:
    r.coarseLatitude === null || r.coarseLongitude === null
      ? null
      : { latitude: r.coarseLatitude, longitude: r.coarseLongitude },
  emergency_country: r.emergencyCountry,
  emergency_number: r.emergencyNumber,
  emergency_number_verified: r.emergencyNumber !== null && r.emergencyNumberVerified,
});

export const createSharePage = (deps: { store: ShareStore }) => ({
  /** GET /public/v1/share/{token}. */
  read: async (token: string) => {
    const hash = shareTokenHash(token);
    if (!hash) throw new ProblemError('not_found');
    const row = await deps.store.view(hash);
    if (!row) throw new ProblemError('not_found');
    await deps.store.viewed(hash);
    return sharePageView(row);
  },
});

export type SharePage = ReturnType<typeof createSharePage>;
