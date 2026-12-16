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
  createSupportReplyAnnouncer,
  n30CollapseKey,
  type AgentReply,
  type SupportReplyAnnouncer,
} from './application/reply-announcer';
