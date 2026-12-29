import { SURFACES } from '@1minitman/contracts';
import {
  ADMIN_SAFETY_ROUTES,
  adminAgeCheckDecideRoute,
  adminAgeCheckDocumentRoute,
  adminCaseAgeCheckRoute,
  adminCaseAssignRoute,
  adminCaseClaimNextRoute,
  adminCaseClaimRoute,
  adminCaseDecideRoute,
  adminCaseGetRoute,
  adminCaseLadderRoute,
  adminCaseListRoute,
  adminCaseQaRoute,
  adminCaseReasonsRoute,
  adminCaseReleaseRoute,
  adminAbuseRuleListRoute,
  adminAbuseRuleCreateRoute,
  adminAbuseRulePatchRoute,
  adminAbuseRuleTestRoute,
  adminAbuseRuleDraftTestRoute,
  adminAbuseRuleHitsRoute,
  adminMacroCreateRoute,
  adminMacroDeleteRoute,
  adminMacroListRoute,
  adminMacroPatchRoute,
  adminCaseUnwatchRoute,
  adminCaseWatchRoute,
  adminSanctionsLadderGetRoute,
  adminSanctionsLadderPutRoute,
  adminAppealListRoute,
  adminAppealGetRoute,
  adminAppealClaimRoute,
  adminAppealDecideRoute,
  adminAppealEvidenceRoute,
  adminReportDuplicateRoute,
  adminReportEvidenceRoute,
  adminReportGetRoute,
  adminReportListRoute,
  adminReportResolveRoute,
  adminReportTriageRoute,
  adminRiskBlocksRoute,
  adminRiskCrossBorderRoute,
  adminRiskDeviceBanRoute,
  adminRiskDeviceUnbanRoute,
  adminRiskDevicesRoute,
  adminRiskIdentityLinkReviewRoute,
  adminRiskIdentityLinksRoute,
  adminRiskIpsRoute,
  adminSanctionReasonCreateRoute,
  adminSanctionReasonListRoute,
  adminSanctionReasonPatchRoute,
} from '@1minitman/contracts/routes';
import { createRouter } from '../platform/http/router';

// Planned admin routes (coordinator, 13 Dec 2026; MOD-09-API-01b, P-0483; TRX-276): their
// contracts exist, their handlers do not. They are written to `openapi/admin-planned.json` by
// `pnpm contracts:generate` and are never registered in the served app or in the admin document
// (`openapi/admin/`), so no admin guard, audit or scan sees an operation that cannot answer. The
// handler task that builds one mounts it on the admin surface and takes it out of this list in the
// same change; `admin-planned.test.ts` fails while a route is in both.

/** The routes whose handlers are served now, by the task that mounted them. */
const BUILT: ReadonlySet<(typeof ADMIN_SAFETY_ROUTES)[number]> = new Set([
  // MOD-09-API-06 (P-0487): A14 cases.
  adminCaseListRoute,
  adminCaseGetRoute,
  adminCaseClaimNextRoute,
  adminCaseClaimRoute,
  adminCaseReleaseRoute,
  adminCaseAssignRoute,
  adminCaseDecideRoute,
  // P-0807 (TRX-582): the reasons A14's decide panel offers, open to cases.claim.
  adminCaseReasonsRoute,
  // P-1200 (TRX-974, GAP-MOD09-89): the ladder's suggestion per reason for a case.
  adminCaseLadderRoute,
  // MOD-09-API-09 (P-0498): A17 abuse rules.
  adminAbuseRuleListRoute,
  adminAbuseRuleCreateRoute,
  adminAbuseRulePatchRoute,
  adminAbuseRuleTestRoute,
  adminAbuseRuleDraftTestRoute,
  adminAbuseRuleHitsRoute,
  // MOD-09-API-09c (P-0501): A17 reason codes and A14 safety macros.
  adminSanctionReasonListRoute,
  adminSanctionReasonCreateRoute,
  adminSanctionReasonPatchRoute,
  adminMacroListRoute,
  adminMacroCreateRoute,
  adminMacroPatchRoute,
  adminMacroDeleteRoute,
  // MOD-09-API-06b (P-0490): watch, QA and the age check.
  adminCaseWatchRoute,
  adminCaseUnwatchRoute,
  adminCaseQaRoute,
  adminCaseAgeCheckRoute,
  adminAgeCheckDecideRoute,
  adminAgeCheckDocumentRoute,
  // MOD-09-API-09b (P-0499): A17 risk views and device bans.
  adminRiskCrossBorderRoute,
  adminRiskIdentityLinksRoute,
  adminRiskIdentityLinkReviewRoute,
  adminRiskBlocksRoute,
  adminRiskDevicesRoute,
  adminRiskDeviceBanRoute,
  adminRiskDeviceUnbanRoute,
  adminRiskIpsRoute,
  // MOD-09-API-08 (P-0494): the sanctions ladder.
  adminSanctionsLadderGetRoute,
  adminSanctionsLadderPutRoute,
  // MOD-09-API-08 (P-0494): A16 appeals.
  adminAppealListRoute,
  adminAppealGetRoute,
  adminAppealClaimRoute,
  adminAppealDecideRoute,
  adminAppealEvidenceRoute,
  // MOD-09-API-07 (P-0491): A14 reports and the frozen evidence.
  adminReportListRoute,
  // P-0653: one report by id.
  adminReportGetRoute,
  adminReportTriageRoute,
  adminReportResolveRoute,
  adminReportDuplicateRoute,
  adminReportEvidenceRoute,
]);

/** The planned admin routes, by the task that builds each handler (MOD-09-API-06 to -09). */
export const ADMIN_PLANNED_ROUTES = ADMIN_SAFETY_ROUTES.filter((route) => !BUILT.has(route));

/** The OpenAPI document of the planned admin routes alone, under the admin base path. */
export const buildAdminPlannedDocument = (version: string) => {
  const router = createRouter();
  for (const route of ADMIN_PLANNED_ROUTES) {
    router.openAPIRegistry.registerPath({
      ...route,
      path: `${SURFACES.admin.basePath}${route.path}`,
    });
  }
  return router.getOpenAPI31Document({
    openapi: '3.1.0',
    info: { title: `${SURFACES.admin.title}: planned routes, not served`, version },
  });
};
