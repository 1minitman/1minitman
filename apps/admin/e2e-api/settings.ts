// Fixed values of the real-API run, shared by the Playwright config (which starts the servers)
// and the spec. Ports differ from the dev servers (4000, 5173) and from the fake-API suite (5183).
export const RANGE_PORT = 4599;
export const API_PORT = 4010;
export const CONSOLE_PORT = 5184;
export const CONSOLE_ORIGIN = `http://localhost:${CONSOLE_PORT}`;

/** The one password the local range server answers as breached. Not a real credential. */
export const BREACHED_PASSWORD = 'password1234';
/**
 * Its SHA-1 in upper-case hex, as the range API keys its answers. Written out, so the stand-in
 * hashes nothing; if the two drift apart, the journey fails at "a breached password is refused".
 */
export const BREACHED_PASSWORD_SHA1 = 'E6B6AFBD6D76BB5D2041542D7D2E3FAC5BB05593';
