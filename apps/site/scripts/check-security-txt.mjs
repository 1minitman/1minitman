// Watches a deployed /.well-known/security.txt (TRX-111, GAP-MOD19-07): fails when the file is
// missing, has no contact, or expires within 30 days. RFC 9116 says an expired file must not be
// used, and the file's date only moves when the site is rebuilt.
//   node apps/site/scripts/check-security-txt.mjs https://example.org
// Run weekly by .github/workflows/security-txt-watch.yml. No dependencies.
const MIN_DAYS = 30;
const DAY = 86_400_000;

/** The problems of one security.txt body, as sentences; empty when it is good. */
export function problemsOf(text, now = Date.now()) {
  const problems = [];
  if (!/^Contact: (mailto:|https:\/\/)\S+$/m.test(text)) problems.push('it has no Contact line');
  const expires = Date.parse(/^Expires: (\S+)$/m.exec(text)?.[1] ?? '');
  if (Number.isNaN(expires)) problems.push('it has no valid Expires line');
  else if (expires <= now) problems.push('it has expired');
  else if (expires - now < MIN_DAYS * DAY) {
    problems.push(
      `it expires in ${Math.floor((expires - now) / DAY)} days (fewer than ${MIN_DAYS}): rebuild the site`,
    );
  }
  return problems;
}

async function main(site) {
  const url = new URL('/.well-known/security.txt', site);
  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(20_000) });
  const type = response.headers.get('content-type') ?? '';
  // A sign-in wall or a not-found page answers with HTML, not with the file.
  if (!response.ok || !type.startsWith('text/plain')) {
    return [`${url.href} answered ${response.status} (${type || 'no content type'})`];
  }
  return problemsOf(await response.text()).map((problem) => `${url.href}: ${problem}`);
}

if (import.meta.url === new URL(process.argv[1], 'file://').href) {
  const site = process.argv[2];
  if (!site) {
    console.error('Usage: node check-security-txt.mjs <site url>');
    process.exit(2);
  }
  const problems = await main(site).catch((error) => [`${site}: ${error.message}`]);
  if (problems.length > 0) {
    console.error(`security.txt watch failed:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    process.exit(1);
  }
  console.log(
    `security.txt on ${site}: present, with a contact, and more than ${MIN_DAYS} days from expiry`,
  );
}
