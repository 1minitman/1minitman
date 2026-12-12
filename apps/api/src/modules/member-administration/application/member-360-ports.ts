import type {
  Member360,
  Member360Section,
  Member360Tab,
  Member360TabResponse,
  MemberReveal,
  RowRevealRequest,
} from '@1minitman/contracts';
import type { AuditContext } from '../../admin-access';

/*
 * The ports of Member 360 (MOD-05-API-03a; plan §4.1, §4.3 rules 2, 3, 5–7). The routes have
 * already run the pipeline (the tab's permission, scoped grants let in); each read matches the
 * member against the admin's `users.read` scope in its own transaction and answers 404 outside
 * it, and the audited reads write their row in that transaction.
 */

export type AdminAuditContext = Extract<AuditContext, { actorKind: 'admin' }>;

export type NotFound = { ok: false; code: 'not_found' };

export interface Member360OverviewInput {
  context: AdminAuditContext;
  memberId: string;
  /** The day ages are counted on; today (UTC) when not given. */
  today?: Date;
}

export interface Member360TabInput<T extends Member360Tab = Member360Tab> {
  context: AdminAuditContext;
  memberId: string;
  tab: T;
  /** Only this section; with `cursor`, its next page. */
  section?: Member360Section<T>;
  cursor?: string;
  today?: Date;
}

export interface Member360Reads {
  /** `GET /members/{id}`: the header and the overview; writes `member.view`. */
  overview(input: Member360OverviewInput): Promise<{ ok: true; value: Member360 } | NotFound>;
  /** `GET /members/{id}/{tab}`; the devices tab writes `member.tab.view`. */
  tab<T extends Member360Tab>(
    input: Member360TabInput<T>,
  ): Promise<{ ok: true; value: Member360TabResponse<T> } | NotFound>;
}

/** A row-level reveal: the device or consent record named, and its fields. */
export interface RowRevealInput {
  context: AdminAuditContext;
  memberId: string;
  request: Omit<RowRevealRequest, 'reason'>;
}

export interface RowReveals {
  reveal(input: RowRevealInput): Promise<{ ok: true; value: MemberReveal } | NotFound>;
}

/** What the row-reveal store returns: the values as stored and the window in seconds. */
export type RowRevealOutcome =
  { ok: true; values: Record<string, string | null>; seconds: number } | NotFound;

export interface RowRevealStore {
  reveal(input: RowRevealInput): Promise<RowRevealOutcome>;
}
