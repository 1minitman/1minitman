/**
 * P-1042 (TRX-818; survey P-1040, coordinator ruling 11): the write routes whose permission is seeded
 * `requires_reason` but whose request does not require a `reason`, each with why. The admin guard enforces a
 * non-empty body `reason` on every other write of such a permission (GET is never asked). Keyed as
 * `METHOD /admin/v1/path` with OpenAPI `{param}` names; `admin-access/reason-check.integration.test.ts` keeps
 * the list exact against the admin OpenAPI document and the seeded flags.
 */
export const REASON_EXEMPT_ROUTES: Readonly<Record<string, string>> = {
  'POST /admin/v1/approvals/{approval_id}/approve': 'its optional `note` is the decision note',
  'POST /admin/v1/approvals/{approval_id}/reject': 'its optional `note` is the decision note',
  'POST /admin/v1/privacy/requests/{id}/complete': 'its optional `note` is the completion note',
  'POST /admin/v1/privacy/requests/{id}/evidence/{evidenceId}/complete':
    'marks a step done; the request itself carries the reason',
  'PATCH /admin/v1/privacy/legal-holds/{id}':
    'release with approver; a reason is GAP-MOD16-67 (a request change, its own task)',
  'POST /admin/v1/offers/{id}/publish': 'publishes a reviewed offer; no body',
  'POST /admin/v1/badges/claim-next': 'a queue lock; the decision carries the reason',
  'POST /admin/v1/badges/{id}/claim': 'a queue lock; the decision carries the reason',
  'POST /admin/v1/badges/{id}/release': 'a queue lock; the decision carries the reason',
  'POST /admin/v1/media/{id}/claim': 'a queue lock; the decision carries the reason',
  'POST /admin/v1/media/{id}/release': 'its `reason` is optional (a claim handed back)',
  'POST /admin/v1/cases/{id}/release': 'its `reason` is optional (a claim handed back)',
  'POST /admin/v1/badges/qa/{case_id}/verdict': 'its `reason` is optional (asked on disagree only)',
  'POST /admin/v1/broadcasts/{id}/estimate': 'counts the audience; changes nothing',
  'POST /admin/v1/templates/{code}/preview': 'renders a preview; changes nothing',
};

/**
 * Each admin contract route's documented permission (`x-admin-permission`), keyed as above, noted
 * by the router as the route registers. The reason check applies only when the guard checks the
 * route's own permission, never a probe of another one (a ban asked from a badge decision, a view
 * flag) or an export's own permission on its download link.
 */
const documented = new Map<string, string>();
export const noteAdminRoutePermission = (route: string, permission: string): void => {
  documented.set(route, permission);
};
export const documentedAdminPermission = (route: string): string | undefined =>
  documented.get(route);

/** Methods that change state: the only ones the reason check reads a body for. */
export const REASON_WRITE_METHODS: ReadonlySet<string> = new Set([
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
]);
