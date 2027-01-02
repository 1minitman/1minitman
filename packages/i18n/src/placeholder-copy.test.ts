import { describe, expect, test } from 'bun:test';
import en from './locales/en';
import { PLACEHOLDER_COPY } from './placeholder-copy';

// P-0951: every key the register lists has English in the bundle, and waits on one of the copy
// gaps the coordinator ruled (P-1016 adds GAP-MOD02-10, the console's own wording;
// P-1056 adds A35's fail-closed words to it; P-1083 adds GAP-MOD10-120, the invoice PDF's wording;
// P-1084 adds GAP-MOD15-35, the website's own wording; P-1090 adds GAP-MOD10-121, the billing web
// app's own wording; P-1111 adds GAP-MOD16-68, the legal viewer's version lines; P-1184 adds
// GAP-MOD03-118, the sign-out's unsent-changes notice; P-1186 adds GAP-MOD03-119, D17's data saver
// switch; P-1179 adds GAP-MOD15-38, W08's story photos line; P-1189 adds GAP-MOD07-52, D17's
// DISCOVERY rows; P-1192 adds GAP-MOD08-70, the microphone primer; P-1201 adds A27's audience and
// the console's staff help to GAP-MOD02-10; P-1208 adds A27's "No, then chat" count to it; P-1203
// adds A19's flagged store trials to it; P-1209 adds A21's price warnings and approval notice;
// P-1207 adds A09's four orders; P-1225 adds the matrix's step-up action, over-the-limit warning and
// read-only refusal; P-1242 adds the billing web app's older copy gaps: GAP-MOD10-108, its
// `web.billing.*` wording, GAP-MOD10-111, the Free and Premium taglines, and GAP-MOD03-83 and
// GAP-MOD03-85, the web sign-in's and reset's provisional lines, and GAP-MOD03-86, the web
// Google and Apple sign-in's link lines; P-1274 adds GAP-STD03-08, a screen-reader label; P-1301
// adds A19's unmatched-renewal refund refusal to GAP-MOD02-10; P-1311 adds A19's waiting payments
// and the refund's renewal check to it; P-1305 adds A19's purchases flagged for review to it;
// P-1316 adds the job.failed notice's title and body to it; P-1323 adds A27's ticket from feedback
// to it; P-1335 adds GAP-MOD00-101, a refusal's words with no reference or no wait; P-1341 adds
// BL1's "Restore purchases" and its outcomes to GAP-MOD10-122; P-1372 removes GAP-MOD00-101's
// three, the owner having approved them as written on 31 Dec 2026; P-1478 adds the website's
// delete-account page to GAP-MOD16-70).
describe('the placeholder copy register (P-0951)', () => {
  const keys = Object.keys(PLACEHOLDER_COPY);
  const catalogue = en as Record<string, string>;

  test('723 keys, each in the en catalogue with words', () => {
    expect(keys).toHaveLength(723);
    expect(keys.filter((key) => !catalogue[key]?.trim())).toEqual([]);
  });

  test('per gap: 26 compare.* (P-1034 adds Incognito), 9 sanction.* and 9 warning texts (P-1483), 4 age-check, 30 seeded keys with no source copy, 26 console refusals, 5 A35 fail-closed words, 21 A27 audience and staff help words (the republish note, ruling (1)), 3 A27 "No, then chat" words, 5 A19 flagged-trial words, 3 A19 review-flag words, 4 A09 orders, 6 A21 price warnings and approval notices, 3 A21 matrix step-up and refusal lines, 19 A19 waiting-payment and renewal-check lines, 2 job.failed notice lines, 4 A27 ticket-from-feedback lines, 5 deletion states (P-1417), 25 A36 Deletions tab lines (P-1418), 15 Erase now lines (P-1445), 1 admin test-code SMS (P-1423), 77 A36 read tab lines (P-1450), 39 A36 Requests lines (P-1451), 52 request page lines (P-1452), 17 request page export, rectify and list lines (P-1458), 18 invoice labels, 7 website labels (P-1175 adds the maintenance time pattern), 4 billing web labels, 104 billing web screen lines, 2 truthful web downgrade lines (GAP-MOD10-59), 2 plan taglines, 5 web sign-in lines, 1 web reset line, 2 web Google and Apple link lines, 17 singular count forms, 2 no-web-purchase lines and 4 BL1 restore lines and 13 P5 and GD5 pay lines and 3 trial offer lines (P-1341), 2 legal viewer version lines, 1 sign-out unsent notice, 2 data saver switch lines, 1 story photos line, 6 D17 discovery lines, 4 microphone primer lines and 1 screenshot Remove label, and 6 D17 intro length lines (P-1308), and 41 AS2–AS5 deletion lines (P-1433) and 28 website delete-account lines (P-1478), and 8 D15 plans lines (P-1434) and 3 upsell button lines (P-1436), and 9 AS1 warnings lines (P-1437), and 16 age-check ID lines (P-1438)', () => {
    const count: Record<string, number> = {};
    for (const gap of Object.values(PLACEHOLDER_COPY)) count[gap] = (count[gap] ?? 0) + 1;
    expect(count).toEqual({
      'GAP-MOD10-15': 26,
      'GAP-MOD09-94': 18,
      'GAP-MOD09-47': 4,
      'GAP-MOD02-15': 30,
      'GAP-MOD02-10': 333,
      'GAP-MOD10-120': 18,
      'GAP-MOD10-122': 22,
      'GAP-MOD16-68': 2,
      'GAP-MOD15-35': 7,
      'GAP-MOD10-121': 4,
      'GAP-MOD10-108': 104,
      'GAP-MOD10-59': 2,
      'GAP-MOD10-111': 2,
      'GAP-MOD03-83': 5,
      'GAP-MOD03-85': 1,
      'GAP-MOD03-86': 2,
      'GAP-STD17-05': 17,
      'GAP-MOD03-118': 1,
      'GAP-MOD03-119': 2,
      'GAP-MOD15-38': 1,
      'GAP-MOD07-52': 6,
      'GAP-MOD08-70': 4,
      'GAP-STD03-08': 1,
      'GAP-MOD03-121': 6,
      'GAP-MOD16-70': 69,
      'GAP-MOD09-104': 16,
      'GAP-MOD09-102': 9,
      'GAP-MOD10-128': 11,
    });
  });
});
