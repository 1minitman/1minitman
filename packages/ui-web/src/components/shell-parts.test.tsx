import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Dialog } from './dialog';
import { SegmentedControl } from './segmented-control';
import { Sheet } from './sheet';

describe('SegmentedControl', () => {
  it('is a named group of buttons with exactly one pressed', async () => {
    const onChange = vi.fn();
    render(
      <SegmentedControl
        label="Theme"
        value="system"
        onChange={onChange}
        options={[
          { value: 'system', label: 'System' },
          { value: 'light', label: 'Light' },
          { value: 'dark', label: 'Dark' },
        ]}
      />,
    );
    const group = screen.getByRole('group', { name: 'Theme' });
    expect(group).toBeVisible();
    expect(screen.getByRole('button', { name: 'System' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getAllByRole('button', { pressed: true })).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: 'Dark' }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith('dark');
  });
});

describe('Sheet', () => {
  const Menu = () => {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Menu
        </button>
        <Sheet
          open={open}
          onOpenChange={setOpen}
          title="Main menu"
          closeLabel="Close menu"
          header={<span>Brand</span>}
        >
          <a href="/members">Members</a>
        </Sheet>
      </>
    );
  };

  it('is a titled dialog that Esc and the close button close, giving focus back', async () => {
    const user = userEvent.setup();
    render(<Menu />);
    const opener = screen.getByRole('button', { name: 'Menu' });
    await user.click(opener);
    expect(screen.getByRole('dialog', { name: 'Main menu' })).toHaveTextContent('Brand');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(opener).toHaveFocus());

    await user.click(opener);
    await user.click(screen.getByRole('button', { name: 'Close menu' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('Dialog with a hidden title', () => {
  it('keeps its name for screen readers and shows no heading row', () => {
    render(
      <Dialog
        open
        onOpenChange={() => undefined}
        title="Command palette"
        hideTitle
        closeLabel="Close"
      >
        <p>Content</p>
      </Dialog>,
    );
    expect(screen.getByRole('dialog', { name: 'Command palette' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
  });
});
