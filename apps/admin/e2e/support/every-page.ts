import type { Page } from '@playwright/test';
import { answerAdminWrites, answerAdmins } from './admins';
import { answerApprovals, answerDecisions, approvals } from './approvals';
import { answerAudit, answerExports } from './audit';
import { answerSubscriptionActions } from './billing-actions';
import { answerBillingOps } from './billing-ops';
import { answerCatalogues } from './catalogues';
import { answerMaintenance, answerRemote, answerVersions } from './config';
import type { FakeConsole } from './console-api';
import { answerFlags } from './flags';
import { answerGroupDetail } from './group-detail';
import { answerGroups } from './groups';
import { answerLegalHolds } from './legal-holds';
import { answerMediaModeration, servePreviews } from './media-moderation';
import { answerDuplicates, answerMember360, answerMemberActions } from './member360';
import { answerMembers } from './members';
import { answerMarkets, answerRateLimits } from './network';
import { answerJobs, answerVendors, answerWebhooks } from './ops';
import { answerPlans } from './plans';
import { answerRbac, answerRbacWrites } from './rbac';
import { answerRefunds } from './refunds';
import { answerRevenueReports } from './revenue-reports';
import { answerSafetyAppeals } from './safety-appeals';
import { answerSafetyCases } from './safety-cases';
import { answerSafetyMacros } from './safety-macros';
import { answerSafetyReports } from './safety-reports';
import { answerSafetyRisk } from './safety-risk';
import { answerSafetyRules } from './safety-rules';
import { answerSafetySanctions } from './safety-sanctions';
import { answerSavedViews } from './saved-views';
import { ALL_VIEW_PERMISSIONS } from './shell';
import { answerSignInLog } from './sign-in-log';
import { answerSpotlight } from './spotlight';
import { answerSupportFeedback } from './support-feedback';
import { answerSupportHelp } from './support-help';
import { answerSupportInbox } from './support-inbox';
import { answerSupportMacros } from './support-macros';
import { answerTranslations } from './translations';
import { answerTuning } from './tuning';

// P-1079 (TRX-855): one fake console that answers every page of the navigation, for checks that
// walk them all (a11y-screens.spec.ts). The admin holds every view permission and the action
// permissions the pages' own controls need, so each page draws its forms and buttons too.

export const EVERY_PERMISSION = [
  ...new Set([
    ...ALL_VIEW_PERMISSIONS,
    'abuse_rules.manage',
    'admins.manage',
    'admins.sessions.revoke',
    'admins.unlock',
    'analytics.export',
    'appeals.decide',
    'approvals.decide',
    'audit.export',
    'audit.verify_chain',
    'billing.disputes',
    'billing.export',
    'billing.reconcile',
    'billing.refund',
    'billing.subscriptions',
    'billing.webhooks_replay',
    'cases.assign',
    'cases.claim',
    'catalogues.manage',
    'config.app_versions',
    'config.flags',
    'config.maintenance',
    'config.markets',
    'config.remote',
    'config.vendors',
    'content.manage',
    'content.review',
    'conversations.read_reported',
    'entitlements.grant',
    'groups.moderate',
    'help.manage',
    'i18n.manage',
    'jobs.read',
    'jobs.run',
    'macros.manage',
    'media.moderate',
    'plans.manage',
    'privacy.legal_holds',
    'reports.action',
    'roles.manage',
    'safety.escalations',
    'sanctions.manage',
    'security.rate_limits',
    'sessions.revoke',
    'spotlight.manage',
    'support.tickets',
    'users.ban',
    'users.export',
    'users.merge',
    'users.pii.read',
    'users.restrict',
    'users.suspend',
  ]),
];

/**
 * Answers what every page reads. The engagement tuning page reads remote config keys of its own,
 * so it is answered on its own path only (`tuning: true`).
 */
export const answerEveryPage = (
  page: Page,
  console: FakeConsole,
  { tuning = false }: { tuning?: boolean } = {},
) => {
  answerSavedViews(console);
  answerRbac(console);
  answerRbacWrites(console);
  answerAdmins(console);
  answerAdminWrites(console);
  const items = approvals();
  answerApprovals(console, { items });
  answerDecisions(console, items);
  answerAudit(console);
  answerExports(console);
  answerSignInLog(console);
  answerMembers(console);
  answerMember360(console);
  answerMemberActions(console);
  answerDuplicates(console);
  answerLegalHolds(console);
  void servePreviews(page);
  answerMediaModeration(console);
  answerSafetyCases(console);
  answerSafetyReports(console);
  answerSafetyAppeals(console);
  answerSafetyRules(console);
  answerSafetySanctions(console);
  answerSafetyRisk(console);
  answerSafetyMacros(console);
  answerRefunds(console);
  answerSubscriptionActions(console);
  answerPlans(console);
  answerBillingOps(console);
  answerRevenueReports(console);
  answerGroups(console);
  answerGroupDetail(console);
  answerCatalogues(console);
  answerSpotlight(console);
  answerTranslations(console);
  answerSupportInbox(console);
  answerSupportMacros(console);
  answerSupportHelp(console);
  answerSupportFeedback(console);
  answerFlags(console);
  answerRemote(console);
  answerVersions(console);
  answerMaintenance(console);
  answerMarkets(console);
  answerVendors(console);
  answerWebhooks(console);
  answerJobs(console);
  answerRateLimits(console);
  if (tuning) answerTuning(console);
};
