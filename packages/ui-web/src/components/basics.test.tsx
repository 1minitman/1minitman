import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Flag } from 'lucide-react';
import { describe, expect, it, vi } from 'vitest';
import { ApprovalNotice } from './approval-notice';
import { Button } from './button';
import { CodeBlock } from './code-block';
import { EmptyState } from './empty-state';
import { ErrorState } from './error-state';
import { KeyValueList } from './key-value-list';
import { MaskedValue } from './masked-value';
import { Notice } from './notice';
import { StatTile } from './stat-tile';
import { StatusBadge } from './status-badge';
import { TierBadge } from './tier-badge';
import { Timeline } from './timeline';

describe('Button', () => {
  it('keeps its label, reports busy and ignores presses while loading', async () => {
    const onClick = vi.fn();
    render(
      <Button loading onClick={onClick}>
        Save draft
      </Button>,
    );
    const button = screen.getByRole('button', { name: 'Save draft' });
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(button).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(button);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('is a plain button by default, so it never submits a form by accident', () => {
    render(<Button>Cancel</Button>);
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveAttribute('type', 'button');
  });

  it('styles a link when asked to render its child', () => {
    render(
      <Button asChild>
        <a href="/members">Open members</a>
      </Button>,
    );
    expect(screen.getByRole('link', { name: 'Open members' })).toHaveAttribute('href', '/members');
  });
});

describe('StatusBadge and TierBadge', () => {
  it('always writes the state, and adds an icon for a signal tone', () => {
    const { container } = render(
      <>
        <StatusBadge form="solid">Open</StatusBadge>
        <StatusBadge tone="error">Banned</StatusBadge>
      </>,
    );
    expect(screen.getByText('Open')).toBeVisible();
    expect(screen.getByText('Banned')).toBeVisible();
    expect(container.querySelectorAll('svg')).toHaveLength(1);
  });

  it('writes the plan name beside the ring for every tier', () => {
    render(
      <>
        <TierBadge tier="basic">Free</TierBadge>
        <TierBadge tier="gold">Gold</TierBadge>
      </>,
    );
    expect(screen.getByText('Free').closest('[data-tier]')).toHaveAttribute('data-tier', 'basic');
    expect(screen.getByText('Gold')).toBeVisible();
  });
});

describe('states', () => {
  it('EmptyState shows a title, a line and its actions', () => {
    render(
      <EmptyState
        title="No members match these filters"
        body="Try removing a filter."
        actions={<Button variant="secondary">Clear all filters</Button>}
      />,
    );
    expect(
      screen.getByRole('heading', { level: 2, name: 'No members match these filters' }),
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Clear all filters' })).toBeVisible();
  });

  it('ErrorState is an alert with a copyable request id and a retry', async () => {
    const onRetry = vi.fn();
    render(
      <ErrorState
        title="Members didn't load"
        message="The server took too long to answer."
        requestId="req_7Hk291c"
        onRetry={onRetry}
        labels={{
          requestId: 'Request id',
          copyRequestId: 'Copy request id',
          copied: 'Copied',
          retry: 'Try again',
        }}
      />,
    );
    const alert = screen.getByRole('alert');
    expect(within(alert).getByText('req_7Hk291c')).toBeVisible();
    expect(within(alert).getByRole('button', { name: 'Copy request id' })).toBeVisible();
    await userEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('ErrorState without a request id or retry shows neither', () => {
    render(
      <ErrorState
        title="Couldn't load"
        message="Check your connection."
        labels={{
          requestId: 'Request id',
          copyRequestId: 'Copy',
          copied: 'Copied',
          retry: 'Try again',
        }}
      />,
    );
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('Notice announces an error at once and other tones politely', () => {
    render(
      <>
        <Notice tone="error" title="Couldn't load evidence.">
          The media link expired.
        </Notice>
        <Notice
          tone="warning"
          title="You're offline."
          icon={Flag}
          live
          action={<a href="/x">Details</a>}
        />
      </>,
    );
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load evidence.");
    expect(screen.getByRole('status')).toHaveTextContent("You're offline.");
  });

  it('Notice is not a live region by default unless it is an error (P-1080 (TRX-856))', () => {
    render(
      <>
        <Notice tone="info" title="Kill switches turn off at once." />
        <Notice tone="success" title="Saved." />
        <Notice title="Read only." />
      </>,
    );
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Kill switches turn off at once.')).toBeVisible();
  });

  it('ApprovalNotice gives the id, the expiry and the link', () => {
    render(
      <ApprovalNotice
        title="Sent for approval"
        idLabel="ID"
        approvalId="…a91c"
        expires="Expires in 72 h"
        action={<a href="/approvals/a91c">View request</a>}
      />,
    );
    expect(screen.getByRole('status')).toHaveTextContent(
      'Sent for approval · ID …a91c · Expires in 72 h',
    );
    expect(screen.getByRole('link', { name: 'View request' })).toBeVisible();
  });
});

describe('records', () => {
  it('KeyValueList is a definition list with copy buttons on ids', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    render(
      <KeyValueList
        copiedLabel="Copied"
        items={[
          {
            id: 'id',
            label: 'Short id',
            value: 'usr_01JD8Q7d10',
            code: true,
            copy: { value: 'usr_01JD8Q7d10', label: 'Copy short id' },
          },
          { id: 'city', label: 'City', value: 'Lagos' },
        ]}
      />,
    );
    expect(screen.getByText('Short id').tagName).toBe('DT');
    await userEvent.click(screen.getByRole('button', { name: 'Copy short id' }));
    expect(writeText).toHaveBeenCalledWith('usr_01JD8Q7d10');
    expect(await screen.findByText('Copied')).toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it('a refused clipboard does not claim a copy', async () => {
    vi.stubGlobal('navigator', {
      clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
    });
    render(
      <CodeBlock
        code="sha256:9c1e"
        label="Record hash"
        copyLabel="Copy hash"
        copiedLabel="Copied"
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Copy hash' }));
    expect(screen.queryByText('Copied')).toBeNull();
    expect(screen.getByRole('group', { name: 'Record hash' })).toHaveTextContent('sha256:9c1e');
    vi.unstubAllGlobals();
  });

  it('Timeline lists events in the order given, with machine-readable times', () => {
    render(
      <Timeline
        label="Account history"
        events={[
          {
            id: '2',
            title: 'Gold started',
            actor: 'Flutterwave',
            time: '12 Sep 2026',
            dateTime: '2026-09-12',
            icon: Flag,
          },
          { id: '1', title: 'Account created', time: '30 Aug 2026' },
        ]}
      />,
    );
    const items = within(screen.getByRole('list', { name: 'Account history' })).getAllByRole(
      'listitem',
    );
    expect(items.map((item) => item.textContent)).toEqual([
      'Gold startedFlutterwave · 12 Sep 2026',
      'Account created30 Aug 2026',
    ]);
  });

  it('MaskedValue offers Reveal only with the permission, and shows the note once revealed', async () => {
    const onReveal = vi.fn();
    const labels = {
      reveal: 'Reveal',
      revealInContext: 'Reveal phone number',
      revealedNote: 'Revealed · reason logged',
      noPermission: 'Hidden · ask a lead',
    };
    const { rerender } = render(
      <MaskedValue masked="+234 ••• 4471" canReveal={false} labels={labels} />,
    );
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText('Hidden · ask a lead')).toBeVisible();

    rerender(<MaskedValue masked="+234 ••• 4471" canReveal onReveal={onReveal} labels={labels} />);
    await userEvent.click(screen.getByRole('button', { name: 'Reveal phone number' }));
    expect(onReveal).toHaveBeenCalledOnce();

    rerender(
      <MaskedValue masked="+234 ••• 4471" revealed="+234 803 555 4471" canReveal labels={labels} />,
    );
    expect(screen.getByText('+234 803 555 4471')).toBeVisible();
    expect(screen.getByText('Revealed · reason logged')).toBeVisible();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('StatTile is one link to the records, described in full', () => {
    render(
      <StatTile
        label="Open reports"
        value="27"
        comparison={{ direction: 'down', value: '−9', period: 'vs previous 7 days' }}
        sparkline={[9, 8, 8, 7, 6, 5, 4]}
        asOf="As of 21:00 WAT"
        linkLabel="View records"
        renderLink={(props) => <a href="/reports?status=open" {...props} />}
      />,
    );
    const link = screen.getByRole('link', {
      name: 'Open reports 27 −9 vs previous 7 days As of 21:00 WAT · View records',
    });
    expect(link).toHaveAttribute('href', '/reports?status=open');
  });

  it('StatTile copes with a flat series and no comparison', () => {
    render(
      <StatTile
        label="MRR"
        value="$0.00"
        sparkline={[0, 0, 0]}
        asOf="As of 21:00 WAT"
        linkLabel="View records"
        renderLink={(props) => <a href="/billing" {...props} />}
      />,
    );
    expect(screen.getByRole('link')).toHaveTextContent('$0.00');
  });
});
