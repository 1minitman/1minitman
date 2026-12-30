// MOD-12 Groups (MOD-12-API-02 onward). Other code imports from here, never from inner folders.
export { createGroupsReads, type GroupsCodecs, type GroupsReads } from './application/groups';
export type { GroupsFlags, GroupsReader } from './application/groups-ports';
export { GROUPS_ENABLED_FLAG, GROUPS_PAGE_SIZE } from './domain/groups';
export { mountGroupsReadRoutes, type GroupsRoutesDeps } from './http/groups-routes';
export { groupsCodecs, postgresGroupsReader } from './infrastructure/groups-store';
export {
  createGroupsCreate,
  OWN_MAX_ENTITLEMENT,
  type GroupsCreate,
  type GroupsWriter,
} from './application/groups-create';
export { mountGroupsCreateRoutes, type GroupsCreateRoutesDeps } from './http/groups-create-routes';
export { postgresGroupsWriter } from './infrastructure/groups-store';
export {
  createGroupsMembership,
  problemOf,
  type GroupsMembership,
  type GroupsMembershipWriter,
} from './application/groups-membership';
export {
  mountGroupsMembershipRoutes,
  type GroupsMembershipRoutesDeps,
} from './http/groups-membership-routes';
export { postgresGroupsMembershipWriter } from './infrastructure/groups-store';
export {
  createGroupsInvites,
  epochMicros,
  type GroupsInvites,
  type GroupsInvitesStore,
} from './application/groups-invites';
export {
  mountGroupsInvitesRoutes,
  type GroupsInvitesRoutesDeps,
} from './http/groups-invites-routes';
export { groupsInvitesCodecs, postgresGroupsInvitesStore } from './infrastructure/groups-store';
export {
  assertMayPost,
  createGroupsMessages,
  GROUP_POST_ENTITLEMENT,
  type GroupsMessages,
  type GroupsMessagesStore,
} from './application/groups-messages';
export {
  mountGroupsMessagesRoutes,
  type GroupsMessagesRoutesDeps,
} from './http/groups-messages-routes';
export {
  groupMessagesCodec,
  postgresGroupsMessagesStore,
} from './infrastructure/groups-messages-store';
export { announceGroupFrame } from './application/groups-messages';
export {
  createGroupSystemMessages,
  type GroupSystemMessageInput,
  type GroupSystemMessages,
  type PostGroupSystemMessage,
} from './application/groups-system-messages';
export {
  createGroupsManage,
  type GroupsManage,
  type GroupsManageStore,
} from './application/groups-manage';
export { mountGroupsManageRoutes, type GroupsManageRoutesDeps } from './http/groups-manage-routes';
export { postgresGroupsManageStore } from './infrastructure/groups-manage-store';
export { postgresGroupCardWrites, type GroupCardWrites } from './infrastructure/group-cards-store';
export {
  createGroupsAdmin,
  type GroupsAdmin,
  type GroupsAdminActor,
  type GroupsAdminStore,
} from './application/groups-admin';
export { mountGroupsAdminRoutes, type GroupsAdminRoutesDeps } from './http/groups-admin-routes';
export {
  ADMIN_GROUPS_PAGE_SETTINGS,
  adminGroupsCodec,
  postgresGroupsAdminStore,
} from './infrastructure/groups-admin-store';
