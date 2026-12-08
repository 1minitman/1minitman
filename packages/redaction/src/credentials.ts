import { REDACTED } from './keys';

/**
 * A JSON Web Token: `eyJ…`, a dot, a second part, a dot, and a third part that may be empty.
 *
 * The parts are runs of letters, digits, `_` and `-`, and a dot is none of those, so the first
 * part always ends where its run ends. The pattern therefore reads that run once and takes the two
 * dotted parts when they follow; when they do not, the run is given back as it was. Written the
 * plain way (`\beyJ[\w-]*\.[\w-]+\.[\w-]*`), a long run such as `eyJ-eyJ-eyJ-…` is read again from
 * every `eyJ` in it, at the cost of the square of its length.
 */
const TOKEN = /\beyJ[A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*)?/g;

/** Bearer credentials and JSON Web Tokens in free text, for the server logger and client reports. */
export const scrubCredentials = (text: string): string =>
  text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${REDACTED}`)
    .replace(TOKEN, (run, dottedParts: string | undefined) =>
      dottedParts === undefined ? run : REDACTED,
    );
