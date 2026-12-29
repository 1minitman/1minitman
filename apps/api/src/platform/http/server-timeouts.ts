/**
 * The API server's idle timeout, in seconds (P-1144, TRX-918): how long Bun keeps a connection
 * that sends nothing. Bun's default is 10 s, which cut the admin event streams (a heartbeat every
 * 25 s, `ADMIN_STREAM_HEARTBEAT_MS`) every 10 s: the browser reconnected and hid it. It must stay
 * above every stream heartbeat (held by a test) and below Bun's maximum, 255. A slow query is
 * bounded by the pools' statement limit (`STATEMENT_TIMEOUT_MS`), not by this.
 */
export const SERVER_IDLE_TIMEOUT_SECONDS = 60;
