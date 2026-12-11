// Does Cloudflare overwrite forged visitor-location headers? (MOD-00-OPS-followup-location-headers,
// P-0340; GAP-MOD01-32, GAP-MOD01-58). The owner runs it against the staging location echo
// (infra/workers/location-echo, behind Access), once with the managed transform "Add visitor
// location headers" off and once with it on. Nothing is written anywhere.
//
//   EDGE_ECHO_URL=https://<staging site host>/__edge-location \
//   CF_ACCESS_CLIENT_ID=<header-check token id> CF_ACCESS_CLIENT_SECRET=<its secret> \
//   node scripts/edge-location-spoof-test.mjs
//
// Exit 0: no forged value reached the echo. Exit 1: at least one did (spoofable). Exit 2: the
// test could not run (missing input, Access refused, not the echo).
import { fileURLToPath } from 'node:url';

/** Values no real caller of the staging site would have. */
export const FORGED = {
  'cf-ipcountry': 'AQ',
  'cf-ipcity': 'Spoofville',
  'cf-ipcontinent': 'AN',
  'cf-iplatitude': '-77.8500',
  'cf-iplongitude': '166.6667',
  'cf-region': 'Spoof Region',
  'cf-region-code': 'SPF',
  'cf-metro-code': '999',
  'cf-postal-code': 'SPOOF1',
  'cf-timezone': 'Antarctica/McMurdo',
};

/** The request.cf field that holds each header's true value. */
const CF_FIELD = {
  'cf-ipcountry': 'country',
  'cf-ipcity': 'city',
  'cf-ipcontinent': 'continent',
  'cf-iplatitude': 'latitude',
  'cf-iplongitude': 'longitude',
  'cf-region': 'region',
  'cf-region-code': 'regionCode',
  'cf-metro-code': 'metroCode',
  'cf-postal-code': 'postalCode',
  'cf-timezone': 'timezone',
};

/**
 * One line per header: the forged value got through ("forged"), Cloudflare replaced it
 * ("overwritten") or the header was dropped ("absent"), and whether what arrived equals
 * Cloudflare's own view of the caller. `echoed` is the echo's answer to the forged request. Never
 * the caller's real location: the lines can be pasted into a pull request.
 */
export const verdicts = (echoed) =>
  Object.entries(FORGED).map(([name, forged]) => {
    const value = echoed?.headers?.[name] ?? null;
    const truth = echoed?.cf?.[CF_FIELD[name]] ?? null;
    const outcome = value === forged ? 'forged' : value === null ? 'absent' : 'overwritten';
    const matchesCf = value !== null && truth !== null && String(truth) === value;
    return { name, outcome, matchesCf };
  });

const main = async () => {
  const url = process.env.EDGE_ECHO_URL;
  const id = process.env.CF_ACCESS_CLIENT_ID;
  const secret = process.env.CF_ACCESS_CLIENT_SECRET;
  if (!url || !id || !secret) {
    console.error('Set EDGE_ECHO_URL, CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET.');
    return 2;
  }
  const access = { 'CF-Access-Client-Id': id, 'CF-Access-Client-Secret': secret };
  const read = async (extra) => {
    const response = await fetch(url, { headers: { ...access, ...extra }, redirect: 'manual' });
    const type = response.headers.get('content-type') ?? '';
    if (response.status !== 200 || !type.startsWith('application/json'))
      throw new Error(
        `HTTP ${response.status} (${type || 'no type'}): Access refused, or not the echo`,
      );
    return response.json();
  };
  let plain;
  let forged;
  try {
    plain = await read({});
    forged = await read(FORGED);
  } catch (error) {
    console.error(`Could not read the echo: ${error.message}`);
    return 2;
  }
  const sent = Object.keys(FORGED).filter((name) => (plain.headers?.[name] ?? null) !== null);
  console.log(`Sent by Cloudflare without forging: ${sent.join(', ') || 'none'}`);
  const lines = verdicts(forged);
  for (const { name, outcome, matchesCf } of lines)
    console.log(`${name.padEnd(15)} ${outcome.padEnd(11)} ${matchesCf ? 'equals request.cf' : ''}`);
  const through = lines.filter((line) => line.outcome === 'forged').map((line) => line.name);
  console.log(
    through.length
      ? `SPOOFABLE: ${through.join(', ')} reached the origin as forged.`
      : 'No forged value reached the origin.',
  );
  return through.length ? 1 : 0;
};

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main();
