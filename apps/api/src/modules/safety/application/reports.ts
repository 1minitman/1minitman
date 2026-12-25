import { REPORT_SCREENSHOTS_MAX, type ReportCreate } from '@1minitman/contracts';
import type { ClosedConversation } from '@1minitman/db';
import { ProblemError } from '../../../platform/errors';
import type { Logger } from '../../../platform/logger';
import { asksForMessages, isMoneyReason, slaDueAt } from '../domain/reports';
import type { AbuseRuleEvaluator } from './abuse-rules';
import type { ReportStore } from './report-ports';

/**
 * Reports, H3 (MOD-09-API-04, P-0486; MOD-09 §4.3 rules 1–8; TRX-278).
 *
 * One member transaction files the report with its severity and due time from the reason (rule 2),
 * freezes its evidence (rule 3: the pair's messages through 0100, a call's time and duration, the
 * caller's own screenshots), opens or joins the reported member's case (rule 5), writes the money
 * trust signal (rule 8) and, with `also_block`, blocks the member (rule 7). After it commits, a
 * money report from a reporter not counted before is checked against the `money.reports` velocity
 * rule, whose `auto_restrict` hit the worker's `abuse.auto_restrict` turns into a restriction pending
 * review (P-0680, TRX-460).
 *
 * Rule 1: nothing is sent to the reported member, and every refusal that depends on them (unknown,
 * blocked the caller, a subject that is not theirs) is the same 404.
 */

export interface ReportsDeps {
  store: ReportStore;
  abuse: AbuseRuleEvaluator;
  /** MOD-08's announceClosed: `conversation.closed` for what `also_block` closed, after commit. */
  announce: (conversation: ClosedConversation, reason: 'blocked', actorId: string) => Promise<void>;
  logger: Logger;
  now?: () => Date;
  /** `reports.screenshots_max`, read per report (P-1008); the contract's 5 is the ceiling. */
  screenshotsMax?: () => Promise<number>;
}

/** P-1008 (TRX-784; GAP-MOD09-08, GAP-MOD09-20): the key's bounds; the contract's cap is its top. */
export const REPORT_SCREENSHOTS_SETTING = {
  fallback: REPORT_SCREENSHOTS_MAX,
  min: 0,
  max: REPORT_SCREENSHOTS_MAX,
} as const;

export interface Reports {
  file(memberId: string, input: ReportCreate): Promise<{ public_ref: string; status: 'open' }>;
  listMine: ReportStore['listMine'];
}

const selfReport = () =>
  new ProblemError('validation', {
    errors: [{ path: 'reported_user_id', code: 'self', message: 'You cannot report yourself' }],
  });

export const createReports = (deps: ReportsDeps): Reports => {
  const now = deps.now ?? (() => new Date());
  return {
    async file(memberId, input) {
      if (input.reported_user_id === memberId) throw selfReport();
      if (deps.screenshotsMax && input.screenshot_media_ids.length > 0) {
        const most = await deps.screenshotsMax();
        if (input.screenshot_media_ids.length > most) {
          throw new ProblemError('validation', {
            errors: [
              {
                path: 'screenshot_media_ids',
                code: 'too_long',
                message: `Too many screenshots (at most ${most})`,
              },
            ],
          });
        }
      }
      const filed = await deps.store.transaction(memberId, async (tx) => {
        const subject = await tx.resolveSubject(input);
        if (!subject) throw new ProblemError('not_found');
        if (subject.reportedUserId === memberId) throw selfReport();

        const reason = await tx.reason(input.reason_key);
        if (!reason?.isActive) {
          throw new ProblemError('validation', {
            errors: [{ path: 'reason_key', code: 'not_allowed', message: 'Choose another reason' }],
          });
        }

        if (input.screenshot_media_ids.length > 0) {
          const rows = new Map(
            (await tx.screenshots(input.screenshot_media_ids)).map((row) => [row.id, row]),
          );
          for (const id of input.screenshot_media_ids) {
            const row = rows.get(id);
            if (
              !row?.ownedEvidence ||
              !['quarantine', 'processing', 'active'].includes(row.status)
            ) {
              throw new ProblemError('not_found');
            }
            if (row.status !== 'active') throw new ProblemError('media_not_ready');
          }
        }

        const dueAt = slaDueAt(now(), reason.slaMinutes);
        if (subject.reportedUserId === null) {
          // A group (P-0738): about the group, no member. No messages, money signal or block;
          // A18's review case (coordinator, Q5 (c)).
          const report = await tx.insertReport({
            reportedUserId: null,
            input,
            includeMessages: false,
            severity: reason.severity,
            slaDueAt: dueAt,
          });
          if (input.screenshot_media_ids.length > 0) {
            await tx.addScreenshots(report.id, input.screenshot_media_ids);
          }
          await tx.openOrJoinGroupCase({
            id: report.id,
            groupId: subject.groupId,
            severity: reason.severity,
            slaDueAt: dueAt,
          });
          return { report, reportedUserId: null, countMoney: false, closed: [] };
        }
        // GAP-MOD09-36: messages are asked only where there is something to freeze: the pair's
        // conversation, or (P-0738) the group room the reported message is in.
        const includeMessages =
          asksForMessages(input) &&
          (subject.groupMessage === true || (await tx.hasConversationWith(subject.reportedUserId)));
        const report = await tx.insertReport({
          reportedUserId: subject.reportedUserId,
          input,
          includeMessages,
          severity: reason.severity,
          slaDueAt: dueAt,
        });
        if (includeMessages) {
          if (subject.groupMessage) await tx.freezeGroupMessages(report.id);
          else await tx.freezeMessages(report.id);
        }
        if (subject.callId) await tx.freezeCall(report.id, subject.callId);
        if (input.screenshot_media_ids.length > 0) {
          await tx.addScreenshots(report.id, input.screenshot_media_ids);
        }
        await tx.openOrJoinCase({
          id: report.id,
          reportedUserId: subject.reportedUserId,
          severity: reason.severity,
          slaDueAt: dueAt,
        });
        let countMoney = false;
        if (isMoneyReason(input.reason_key)) {
          await tx.recordMoneySignal(report.id, subject.reportedUserId);
          countMoney = await tx.firstMoneyReportFrom(report.id, subject.reportedUserId);
        }
        const closed = input.also_block ? await tx.block(subject.reportedUserId, 'report') : [];
        return { report, reportedUserId: subject.reportedUserId, countMoney, closed };
      });

      // Rule 7: the frames of what the block closed, best effort (MOD-08's announceClosed). The
      // member blocked reads `unmatched` (rule 12); nothing names the report (rule 1).
      for (const conversation of filed.closed) {
        try {
          await deps.announce(conversation, 'blocked', memberId);
        } catch (error) {
          deps.logger.error('closed conversation not announced', {
            conversation: conversation.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      // Rule 8: one count per distinct reporter; the rule decides, after the report is safe.
      if (filed.countMoney && filed.reportedUserId) {
        try {
          await deps.abuse.evaluate({
            surface: 'report',
            text: '',
            locale: 'en',
            userId: filed.reportedUserId,
            subjectRef: filed.report.id,
          });
        } catch (error) {
          deps.logger.error('money report rule not evaluated', {
            report: filed.report.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return { public_ref: filed.report.publicRef, status: filed.report.status };
    },
    listMine: (memberId, query) => deps.store.listMine(memberId, query),
  };
};
