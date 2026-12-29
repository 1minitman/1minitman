// MOD-14 support (MOD-14-API-02, P-0544): member tickets, messages and feedback; the member side of
// an agent's reply (N30, support.message.new) for MOD-14-API-03.
export {
  mountSupportRoutes,
  SUPPORT_MESSAGE_PAGE,
  SUPPORT_TICKET_PAGE,
  type SupportRoutesDeps,
} from './http/support-routes';
export {
  postgresSupportStore,
  type SupportMessage,
  type SupportStore,
  type SupportTicket,
} from './infrastructure/support-store';
export {
  ADMIN_SUPPORT_PAGE,
  ADMIN_SUPPORT_PAGE_SETTINGS,
  mountAdminSupportRoutes,
  SUPPORT_PERMISSION,
  type AdminSupportRoutesDeps,
} from './http/admin-support-routes';
export {
  postgresAdminSupportStore,
  postgresSupportEventTicket,
  supportTicketReassigner,
  unwiredSupportEscalation,
  type AdminActor,
  type AdminReader,
  type AdminSupportStore,
  type SupportEscalation,
  type SupportEscalationCase,
} from './infrastructure/admin-support-store';
export {
  caseScopeCoversTicket,
  SAFETY_CHANNEL,
  SAFETY_TICKET_PERMISSION,
  safetyTicketVisible,
  SUPPORT_TICKETS_PERMISSION,
  ticketPermission,
  ticketStreamVisible,
  ticketVisible,
  type InboxTicketTarget,
  type SafetyTicketTarget,
} from './domain/safety-visibility';
export { caseScopesCoverSql, isSafetyChannelSql } from './infrastructure/safety-visibility-sql';
export {
  createSupportReplyAnnouncer,
  n30CollapseKey,
  type AgentReply,
  type SupportReplyAnnouncer,
} from './application/reply-announcer';
export {
  noSupportStreamEvents,
  supportStreamEvents,
  type SupportEventTicket,
  type SupportStreamEvents,
} from './application/stream-events';
export { withSupportStreamEvents } from './infrastructure/support-stream-store';
