// MOD-14 help centre, support macros and feedback for staff (MOD-14-API-04, P-0572). The member
// help centre is `../help` (MOD-14-API-01): it reads what this module publishes, by
// `live_revision_id`, and is not changed here.
export {
  ADMIN_HELP_PAGE,
  ADMIN_HELP_PAGE_SETTINGS,
  FEEDBACK_PERMISSION,
  HELP_PERMISSION,
  MACROS_PERMISSION,
  mountHelpAdminRoutes,
  type HelpAdminRoutesDeps,
} from './http/help-admin-routes';
export { macroTextProblem, MACRO_PLACEHOLDER } from './domain/macro-text';
export {
  postgresAdminHelpStore,
  REVIEW_PERMISSION,
  SAFETY_CATEGORY,
  SAFETY_REVIEW_PERMISSION,
  type AdminHelpStore,
  type HelpAdminActor,
  type HelpArticleRow,
  type HelpCategoryRow,
} from './infrastructure/help-admin-store';
export {
  postgresSupportMacroStore,
  type SupportMacro,
  type SupportMacroStore,
} from './infrastructure/support-macro-store';
export {
  feedbackInScope,
  postgresFeedbackStore,
  type FeedbackStore,
} from './infrastructure/feedback-store';
export { asProblem, sqlStateOf } from './infrastructure/db-errors';
