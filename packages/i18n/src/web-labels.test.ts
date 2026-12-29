import { describe, expect, test } from 'bun:test';
import en from './locales/en';
import { PLACEHOLDER_COPY } from './placeholder-copy';

// P-1272 (TRX-1046): BL1's button that opens plan management and BL3's button that cancels the
// plan read differently, so the one that only opens a panel is never labelled as cancelling.
describe('the billing web app manage labels (P-1272)', () => {
  const catalogue = en as Record<string, string>;

  test('opening plan management and cancelling the plan have different words', () => {
    const open = catalogue['web.billing.manage.open'];
    const cancel = catalogue['web.billing.manage.cancel'];
    expect(open).toBeTruthy();
    expect(cancel).toBeTruthy();
    expect(open).not.toBe(cancel);
  });

  test('the opening label is placeholder copy under GAP-MOD10-108', () => {
    expect(PLACEHOLDER_COPY['web.billing.manage.open' as keyof typeof PLACEHOLDER_COPY]).toBe(
      'GAP-MOD10-108',
    );
  });
});
