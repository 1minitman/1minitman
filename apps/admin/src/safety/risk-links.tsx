import {
  Button,
  DataTable,
  EmptyState,
  Notice,
  SegmentedControl,
  StatusBadge,
  TextInput,
  type DataTableColumn,
  useInvalidSubmit,
} from '@1minitman/ui-web';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { LoadFailed, Loading, ReasonField } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { useCursorStack } from '../lib/cursor-stack';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { problemMessage } from '../lib/problem';
import { PAGE_SIZE, percent, reasonOk, type IdentityLink } from '../lib/risk';
import { useRiskActions } from './risk-actions';
import { MemberName } from './risk-counts';
import { linkTypeLabel, reviewLabel } from './risk-labels';
import { linksQuery } from './risk-queries';

// A17's related accounts (MOD-09-ADM-03 part c, P-0795; coordinator Q1, 22 Dec 2026): one member's
// identity links either way, highest confidence first, opened from the member's page or by their
// id. Reviewing a link (confirmed, or not a duplicate) needs `cases.claim` and is done here, with
// `If-Match` as the link's review time. A banned linked account is said in words.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function LinksTab({
  user,
  canReview,
  onUser,
}: {
  user: string | undefined;
  canReview: boolean;
  onUser: (user: string) => void;
}) {
  const [typed, setTyped] = useState(user ?? '');
  const typedOk = UUID.test(typed.trim());
  return (
    <div data-testid="risk.links">
      <form
        className="mb-4 flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (typedOk) onUser(typed.trim().toLowerCase());
        }}
      >
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.risk.member_id')}
          <TextInput
            value={typed}
            frameClassName="w-96"
            spellCheck={false}
            data-testid="risk.member_id"
            onChange={(event) => setTyped(event.target.value)}
          />
        </label>
        <Button type="submit" variant="secondary" disabled={!typedOk} data-testid="risk.show_links">
          {t('admin.risk.show_links')}
        </Button>
      </form>
      {user ? (
        <LinkList key={user} user={user} canReview={canReview} />
      ) : (
        <div data-testid="risk.links_empty">
          <EmptyState title={t('admin.risk.links_pick')} body={t('admin.risk.links_pick_body')} />
        </div>
      )}
    </div>
  );
}

function LinkList({ user, canReview }: { user: string; canReview: boolean }) {
  const [cursors, setCursors] = useCursorStack(user);
  const [reviewing, setReviewing] = useState<IdentityLink | null>(null);
  const [saved, setSaved] = useState<IdentityLink | null>(null);
  const query = useQuery({
    ...linksQuery(user, cursors.at(-1)),
    placeholderData: keepPreviousData,
  });
  if (query.isPending) return <Loading />;
  if (query.isError) {
    return (
      <LoadFailed
        title={t('admin.risk.links_failed')}
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    );
  }
  const page = query.data;
  const columns: DataTableColumn<IdentityLink>[] = [
    {
      id: 'linked',
      header: t('admin.risk.column_linked'),
      priority: true,
      cell: (link) => (
        <span data-testid="links.linked">
          <MemberName member={link.linked} />
          {link.linked_banned ? (
            <span className="ml-2">
              <StatusBadge tone="error">{t('admin.risk.banned')}</StatusBadge>
            </span>
          ) : null}
        </span>
      ),
    },
    {
      id: 'type',
      header: t('admin.risk.column_link_type'),
      cell: (link) => <span data-testid="links.type">{linkTypeLabel(link.link_type)}</span>,
    },
    {
      id: 'confidence',
      header: t('admin.risk.column_confidence'),
      cell: (link) => (
        <span className="font-mono" data-testid="links.confidence">
          {percent(link.confidence)}
        </span>
      ),
    },
    {
      id: 'review',
      header: t('admin.risk.column_review'),
      cell: (link) => (
        <span data-testid="links.review">
          {reviewLabel(link.review_status)}
          {link.reviewed_by && link.reviewed_at ? (
            <span className="block text-caption text-fg-2">
              {t('admin.risk.reviewed_by', {
                name: link.reviewed_by.display_name,
                at: formatDayTime(link.reviewed_at),
              })}
            </span>
          ) : null}
        </span>
      ),
    },
    {
      id: 'created',
      header: t('admin.risk.column_found'),
      cell: (link) => formatDayTime(link.created_at),
    },
  ];
  return (
    <>
      {saved ? (
        <div className="mb-4" data-testid="links.saved">
          <Notice
            live
            tone="success"
            title={t('admin.risk.review_saved', { status: reviewLabel(saved.review_status) })}
          />
        </div>
      ) : null}
      {page.items.length === 0 ? (
        <div data-testid="links.none">
          <EmptyState title={t('admin.risk.links_none')} />
        </div>
      ) : (
        <DataTable
          caption={t('admin.risk.links_caption')}
          columns={columns}
          rows={page.items}
          getRowId={(link) => link.id}
          getRowLabel={(link) => link.linked.nickname ?? link.id}
          {...(canReview
            ? {
                rowActions: (link: IdentityLink) => (
                  <Button
                    variant="ghost"
                    size="compact"
                    data-testid="links.review_open"
                    onClick={() => {
                      setSaved(null);
                      setReviewing(link);
                    }}
                  >
                    {t('admin.risk.review')}
                  </Button>
                ),
              }
            : {})}
          labels={dataTableLabels<IdentityLink>(PAGE_SIZE)}
          data-testid="links.table"
          {...(page.next_cursor || cursors.length > 0
            ? {
                pager: {
                  summary: '',
                  hasPrevious: cursors.length > 0,
                  hasNext: page.next_cursor !== null,
                  onPrevious: () => setCursors((list) => list.slice(0, -1)),
                  onNext: () =>
                    page.next_cursor && setCursors((list) => [...list, page.next_cursor!]),
                },
              }
            : {})}
        />
      )}
      {reviewing ? (
        <ReviewPanel
          key={reviewing.id}
          link={reviewing}
          onDone={(link) => {
            setReviewing(null);
            setSaved(link);
          }}
          onReload={() => {
            setReviewing(null);
            void query.refetch();
          }}
          onCancel={() => setReviewing(null)}
        />
      ) : null}
    </>
  );
}

function ReviewPanel({
  link,
  onDone,
  onReload,
  onCancel,
}: {
  link: IdentityLink;
  onDone: (link: IdentityLink) => void;
  onReload: () => void;
  onCancel: () => void;
}) {
  const actions = useRiskActions();
  const [status, setStatus] = useState<'confirmed' | 'not_duplicate'>(
    link.review_status === 'not_duplicate' ? 'not_duplicate' : 'confirmed',
  );
  const [reason, setReason] = useState('');
  const [tried, setTried] = useState(false);
  const [stale, setStale] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  // P-1079 (TRX-855): a refused send moves focus to the first field to fix.
  const { scopeRef, focusInvalid } = useInvalidSubmit();
  const send = async () => {
    setTried(true);
    if (!reasonOk(reason)) {
      focusInvalid();
      return;
    }
    const outcome = await actions.reviewLink(link, status, reason.trim());
    if (outcome.kind === 'done') onDone(outcome.value);
    else if (outcome.kind === 'stale') setStale(true);
    else if (outcome.kind === 'invalid' || outcome.kind === 'refused') {
      setProblem(problemMessage(outcome.problem));
    }
  };

  return (
    <section
      ref={scopeRef}
      className="mt-6 max-w-2xl rounded border border-border p-4"
      aria-labelledby="links-review-title"
      data-testid="links.review_panel"
    >
      {/* P-1080 (TRX-856): an h2, the first level under the page's h1. */}
      <h2 id="links-review-title" className="mb-1 text-heading-sm font-bold">
        {t('admin.risk.review_title', { name: link.linked.nickname ?? link.id })}
      </h2>
      <p className="mb-4 text-body-sm text-fg-2">
        {t('admin.risk.review_now', { status: reviewLabel(link.review_status) })}
      </p>
      {stale ? (
        <div className="mb-4" data-testid="links.stale">
          <Notice live tone="warning" title={t('admin.risk.review_stale')}>
            <Button variant="secondary" size="compact" onClick={onReload}>
              {t('admin.risk.load_latest')}
            </Button>
          </Notice>
        </div>
      ) : null}
      {problem ? (
        <div className="mb-4" data-testid="links.problem">
          <Notice tone="error" title={problem} />
        </div>
      ) : null}
      <div className="mb-4">
        <SegmentedControl
          label={t('admin.risk.review_choice')}
          options={[
            { value: 'confirmed', label: reviewLabel('confirmed') },
            { value: 'not_duplicate', label: reviewLabel('not_duplicate') },
          ]}
          value={status}
          onChange={(value) => setStatus(value as 'confirmed' | 'not_duplicate')}
        />
      </div>
      <ReasonField
        id="links-review-reason"
        value={reason}
        onChange={setReason}
        {...(tried && !reasonOk(reason) ? { error: t('admin.risk.reason_needed') } : {})}
      />
      <div className="mt-4 flex gap-3">
        <Button
          disabled={actions.busy || stale}
          onClick={() => void send()}
          data-testid="links.send"
        >
          {t('admin.risk.review_send')}
        </Button>
        <Button variant="ghost" onClick={onCancel} data-testid="links.cancel">
          {t('admin.risk.cancel')}
        </Button>
      </div>
    </section>
  );
}
