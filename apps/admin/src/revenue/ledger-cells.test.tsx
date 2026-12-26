import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Credit, Money } from './ledger-cells';

// P-1080 (TRX-856): the spoken form of an amount is text a screen reader reads, not an
// `aria-label` on a span with no role (which ARIA 1.2 does not allow and readers ignore).
describe('Money and Credit cells', () => {
  it('Money shows the figures and gives the amount in words as visually hidden text', () => {
    const { container } = render(<Money cents={975} testId="billing.amount" />);
    expect(container.querySelector('[aria-label]')).toBeNull();
    const shown = screen.getByTestId('billing.amount');
    expect(shown).toHaveTextContent('$9.75');
    expect(shown).toHaveAttribute('aria-hidden', 'true');
    const words = screen.getByTestId('billing.amount.words');
    expect(words).toHaveTextContent('9 dollars 75 cents');
    expect(words).toHaveClass('sr-only');
    expect(words).not.toHaveAttribute('aria-hidden');
  });

  it('Money without a test id still carries the words', () => {
    const { container } = render(<Money cents={100} />);
    expect(container.querySelector('.sr-only')).toHaveTextContent('1 dollar');
    expect(container.querySelector('[data-testid]')).toBeNull();
  });

  it('Credit shows the credit and reads it in words', () => {
    const { container } = render(<Credit cents={167} />);
    expect(container.querySelector('[aria-label]')).toBeNull();
    expect(screen.getByTestId('billing.credit')).toHaveTextContent('− $1.67 credit');
    expect(screen.getByTestId('billing.credit')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByTestId('billing.credit.words')).toHaveTextContent(
      'credit of 1 dollar 67 cents',
    );
  });
});
