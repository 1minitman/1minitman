import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Select, TextArea, TextInput } from './input';

// P-1080 (TRX-856): reflow at 320 px (WCAG 1.4.10). A width a page passes in `frameClassName`
// is a preferred width: the frame never grows past its container, and a label holding text and
// a frame may wrap the frame onto its own line (the `data-control-frame` rule in styles.css).
describe('control frames', () => {
  it('a Select keeps the width the page asks for, capped at its container', () => {
    render(
      <label>
        Permission
        <Select frameClassName="w-60" defaultValue="">
          <option value="">Any permission</option>
        </Select>
      </label>,
    );
    const frame = screen.getByRole('combobox', { name: /Permission/ }).parentElement!;
    expect(frame).toHaveAttribute('data-control-frame');
    expect(frame).toHaveClass('w-60', 'max-w-full');
    expect(frame).not.toHaveClass('w-full');
  });

  it('a TextInput and a TextArea are marked and capped the same way', () => {
    render(
      <>
        <TextInput aria-label="Member id" frameClassName="w-96" />
        <TextArea aria-label="Note" />
      </>,
    );
    for (const name of ['Member id', 'Note']) {
      const frame = screen.getByRole('textbox', { name }).parentElement!;
      expect(frame).toHaveAttribute('data-control-frame');
      expect(frame).toHaveClass('max-w-full');
    }
  });
});
