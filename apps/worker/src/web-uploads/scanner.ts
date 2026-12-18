// The scanner port of `web_uploads.scan` (MOD-14-WRK-01, P-0567; TRX-352; DEC-036). DEC-036 (owner,
// 26 Nov 2026): images are re-encoded with `sharp` and only documents are scanned, with ClamAV
// started on demand by the job. That adapter is an owner-reserved pull request; until it lands the
// placeholder below stands in (GAP-MOD14-37).

/** `unavailable`: the scanner could not decide; the upload stays pending for the next sweep. */
export type ScanVerdict = 'clean' | 'infected' | 'unavailable';

export interface UploadScanner {
  scan(input: { bytes: Uint8Array; mimeType: string }): Promise<ScanVerdict>;
}

/**
 * PLACEHOLDER (GAP-MOD14-37; coordinator, 15 Dec 2026): scans nothing. In production every upload
 * is `unavailable`, so none is ever marked clean there and none can be opened or attached; anywhere
 * else every upload that passed the type check is `clean`, so staging works end to end.
 */
export const placeholderUploadScanner = (appEnv: string): UploadScanner => ({
  scan: () => Promise.resolve(appEnv === 'production' ? 'unavailable' : 'clean'),
});
