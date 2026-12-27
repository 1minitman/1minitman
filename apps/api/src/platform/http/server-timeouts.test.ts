import { WS_HEARTBEAT_SECONDS } from '@1minitman/contracts';
import { describe, expect, test } from 'bun:test';
import { ADMIN_STREAM_HEARTBEAT_MS } from '../realtime/sse-hub';
import { SERVER_IDLE_TIMEOUT_SECONDS } from './server-timeouts';

// P-1144 (TRX-918): Bun's default idle timeout (10 s) cut the admin event streams, whose heartbeat
// is every 25 s. The server's explicit value must stay above every heartbeat and within Bun's limit.
describe('the API server idle timeout (P-1144)', () => {
  test('is above the admin stream heartbeat and the socket heartbeat', () => {
    expect(SERVER_IDLE_TIMEOUT_SECONDS * 1000).toBeGreaterThan(ADMIN_STREAM_HEARTBEAT_MS);
    expect(SERVER_IDLE_TIMEOUT_SECONDS).toBeGreaterThan(WS_HEARTBEAT_SECONDS);
  });

  test('is a whole number of seconds Bun accepts (1 to 255) and not its 10 s default', () => {
    expect(Number.isInteger(SERVER_IDLE_TIMEOUT_SECONDS)).toBe(true);
    expect(SERVER_IDLE_TIMEOUT_SECONDS).toBeGreaterThan(10);
    expect(SERVER_IDLE_TIMEOUT_SECONDS).toBeLessThanOrEqual(255);
  });
});
