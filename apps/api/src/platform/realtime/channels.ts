/*
 * Redis keys and pub/sub channels of the realtime layer ([DD §14], TRX-053). Every name here is
 * sourced; nothing else in the API spells them.
 */

/** Events for one member, on every instance that holds one of their sockets [DD §14]. */
export const userChannel = (userId: string) => `ch:user:${userId}`;

/** Events for one conversation's open sockets [DD §14], [TR §4.2]. */
export const conversationChannel = (conversationId: string) => `ch:conv:${conversationId}`;

/** Admin SSE events for one staff member (TRX-053). */
export const adminChannel = (adminId: string) => `ch:admin:${adminId}`;

/** Admin SSE events for every staff member, filtered per stream (TRX-053). */
export const ADMIN_ALL_CHANNEL = 'ch:admin:all';

/**
 * Sampled requests for the A32 Live view (MOD-17-API-03b, TRX-619): published only while an instance
 * holds a `GET /admin/v1/network/stream` open on it, and only what the Live table shows.
 */
export const NETWORK_SAMPLES_CHANNEL = 'ch:network:samples';

/** Set of a member's open connection ids, 120 s TTL refreshed by the heartbeat [DD §14]. */
export const connectionKey = (userId: string) => `ws:conn:${userId}`;

/** A member's live presence, 120 s TTL refreshed by the heartbeat [DD §14] (MOD-07, P-0437). */
export const presenceKey = (userId: string) => `presence:${userId}`;
