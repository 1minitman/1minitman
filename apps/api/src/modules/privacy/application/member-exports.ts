import { ProblemError } from '../../../platform/errors';
import { linkDecision, secondsUntil } from '../domain/exports';
import type { MemberDataExport, MemberExportStore } from './ports';

/*
 * The member data export (MOD-16-API-03; plan rule 11; TRX-411; coordinator rulings of
 * 16 Dec 2026, Q1). No logger is taken on purpose: a signed link is a bearer credential for the
 * member's whole archive and is never written to a log; the routes log nothing of these answers.
 */

/** Signs a GET of an object in the `exports` bucket for `seconds` (the storage port). */
export type MemberExportSigner = (key: string, seconds: number) => { url: string };

export interface MemberExportsDeps {
  store: MemberExportStore;
  /** Null when the API has no object storage: the link answers 503 `dependency_unavailable`. */
  sign: MemberExportSigner | null;
  /**
   * The longest life of a link: `storage.download_url_seconds`, read on every link (P-0993), or
   * a fixed number in tests.
   */
  linkSeconds: number | (() => Promise<number>);
  now?: () => Date;
}

export interface MemberExportLink {
  url: string;
  expires_at: string;
}

export const createMemberExports = (deps: MemberExportsDeps) => {
  const now = deps.now ?? (() => new Date());

  /** Rule 11: today's request, or 429 `rate_limited` until the next day starts. */
  const request = async (memberId: string): Promise<MemberDataExport> => {
    const result = await deps.store.request(memberId);
    if ('created' in result) return result.created;
    throw new ProblemError('rate_limited', {
      retry_after_seconds: secondsUntil(result.nextAllowedAt, now()),
    });
  };

  const latest = async (memberId: string): Promise<MemberDataExport> => {
    const row = await deps.store.latest(memberId);
    if (!row) throw new ProblemError('not_found');
    return row;
  };

  /**
   * Ruling Q1: a signed link to the latest export while it is ready, for min(`linkSeconds`, the
   * seconds left until `link_expires_at`); the download is recorded in the same transaction
   * (`downloaded_at` once), so a refusal records nothing.
   */
  const downloadLink = async (memberId: string): Promise<MemberExportLink> => {
    const { sign } = deps;
    if (!sign) throw new ProblemError('dependency_unavailable');
    const at = now();
    const linkSeconds =
      typeof deps.linkSeconds === 'function' ? await deps.linkSeconds() : deps.linkSeconds;
    const link = await deps.store.downloadLatest(memberId, ({ row, storageKey }) => {
      const decision = linkDecision(
        {
          status: row.status,
          storageKey,
          linkExpiresAt: row.link_expires_at ? new Date(row.link_expires_at) : null,
        },
        at,
        linkSeconds,
      );
      if (!decision.ok) throw new ProblemError(decision.code);
      const signed = sign(decision.storageKey, decision.seconds);
      return {
        url: signed.url,
        expires_at: new Date(at.getTime() + decision.seconds * 1000).toISOString(),
      };
    });
    if (!link) throw new ProblemError('not_found');
    return link;
  };

  return { request, latest, downloadLink };
};

export type MemberExports = ReturnType<typeof createMemberExports>;
