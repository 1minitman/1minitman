// Fixed values of the real-API run, shared by the Playwright config (which starts the servers)
// and the spec. Ports differ from the dev servers (4000, 5173) and from the fake-API suite (5183).
export const RANGE_PORT = 4599;
export const API_PORT = 4010;
export const CONSOLE_PORT = 5184;
export const CONSOLE_ORIGIN = `http://localhost:${CONSOLE_PORT}`;

/** The one password the local range server answers as breached. Not a real credential. */
export const BREACHED_PASSWORD = 'password1234';
