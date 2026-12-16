// MOD-12 Groups (MOD-12-API-02 onward). Other code imports from here, never from inner folders.
export { createGroupsReads, type GroupsCodecs, type GroupsReads } from './application/groups';
export type { GroupsFlags, GroupsReader } from './application/groups-ports';
export { GROUPS_ENABLED_FLAG, GROUPS_PAGE_SIZE } from './domain/groups';
export { mountGroupsReadRoutes, type GroupsRoutesDeps } from './http/groups-routes';
export { groupsCodecs, postgresGroupsReader } from './infrastructure/groups-store';
