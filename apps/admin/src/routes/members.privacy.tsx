import {
  Button,
  DataTable,
  EmptyState,
  Field,
  Select,
  StatusBadge,
  TextInput,
  type DataTableColumn,
} from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useAdminNames, useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading, SentNotices, useSent } from '../access/rbac-ui';
import { formatDay } from '../auth/format';
import { useCursorStack } from '../lib/cursor-stack';
import { t, type MessageKey } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import {
  LEGAL_HOLDS_PERMISSION,
  PRIVACY_TABS,
  LEGAL_HOLD_SCOPES,
  LEGAL_HOLD_STATUSES,
  holdBadge,
  holdsQueryOf,
  isUuid,
  privacySearch,
  reasonPreview,
  reviewOverdue,
  scopeLabel,
  statusLabel,
  type LegalHold,
  type LegalHoldScope,
  type LegalHoldStatus,
  type PrivacyTab,
} from '../lib/legal-holds';
import { DELETIONS_PERMISSION, ERASE_PERMISSION } from '../lib/privacy-deletions';
import { adminName, shortId } from '../lib/rbac';
import { useValidSearch } from '../lib/route-search';
import { BiometricsTab } from '../privacy/biometrics-tab';
import { ConsentsTab } from '../privacy/consents-tab';
import { DeletionsTab } from '../privacy/deletions-tab';
import { ExportsTab } from '../privacy/exports-tab';
import { PlaceHoldDialog } from '../privacy/legal-hold-dialogs';
import { RequestsTab } from '../privacy/requests-tab';
import { RetentionTab } from '../privacy/retention-tab';
import { HOLDS_PAGE_SIZE, holdsQuery } from '../privacy/legal-hold-queries';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A36 `/members/privacy` (MOD-16-ADM-02, P-1376, TRX-1151; MOD-16 plan §3.2 A36;
// coordinator, 31 Dec 2026). The page's tabs come one task at a time; the first is Legal holds
// (`privacy.legal_holds`): the register, LH-nnn, with its status, scope, requester and review date,
// and "Place a hold" as an approval request. The status, scope kind and "review due" filters are
// in the URL; the scope id is not (it can be a member id) and stays in the page. The reason shows
// in full only on the hold's page. P-1418 (TRX-1193) adds Deletions (`privacy.requests`), read
// only; each tab shows only to an admin with its permission, and the open tab is in the URL
// (`tab=deletions`; Legal holds is the default). P-1450 (TRX-1225) adds the read tabs Exports,
// Consents, Retention and Biometrics, each under `privacy.requests`; P-1451 (TRX-1226) the Requests
// register, A36's first tab.

export const Route = createFileRoute('/members/privacy')({
  validateSearch: privacySearch,
  component: PrivacyPage,
});

const TAB_PERMISSION: Record<PrivacyTab, string> = {
  requests: DELETIONS_PERMISSION,
  exports: DELETIONS_PERMISSION,
  deletions: DELETIONS_PERMISSION,
  consents: DELETIONS_PERMISSION,
  retention: DELETIONS_PERMISSION,
  biometrics: DELETIONS_PERMISSION,
  holds: LEGAL_HOLDS_PERMISSION,
};

const TAB_LABEL: Record<PrivacyTab, MessageKey> = {
  requests: 'admin.privacy.tab_requests',
  exports: 'admin.privacy.tab_exports',
  deletions: 'admin.deletions.tab',
  consents: 'admin.privacy.tab_consents',
  retention: 'admin.privacy.tab_retention',
  biometrics: 'admin.privacy.tab_biometrics',
  holds: 'admin.legal_holds.tab_holds',
};

function PrivacyPage() {
  const { holds } = useHolds();
  const { sent, add } = useSent();
  const search = useValidSearch(Route);
  const navigate = Route.useNavigate();
  const open = PRIVACY_TABS.filter((tab) => holds(TAB_PERMISSION[tab]));
  const asked = search.tab ?? 'holds';
  // A tab named in the URL that the admin cannot open says so; the default falls to one they can.
  const tab = open.includes(asked) ? asked : search.tab ? null : (open[0] ?? null);
  const choose = (next: PrivacyTab) =>
    void navigate({ search: next === 'holds' ? {} : { tab: next }, replace: true });

  let body: ReactNode;
  if (open.length === 0) {
    body = (
      <div data-testid="privacy.no_tabs">
        <EmptyState
          title={t('admin.legal_holds.no_tabs_title')}
          body={t('admin.legal_holds.no_tabs_body')}
        />
      </div>
    );
  } else {
    body = (
      <PrivacyTabs open={open} tab={tab} onChoose={choose}>
        {tab === null ? (
          <div data-testid="privacy.tab_no_access">
            <EmptyState
              title={t('admin.member360.tab_no_access')}
              body={t('admin.member360.tab_no_access_body', {
                permission: TAB_PERMISSION[asked],
              })}
            />
          </div>
        ) : tab === 'requests' ? (
          <RequestsTab
            search={search}
            onFilter={(next) =>
              void navigate({
                search: privacySearch({ tab: 'requests', ...next }),
                replace: true,
              })
            }
          />
        ) : tab === 'exports' ? (
          <ExportsTab
            search={search}
            onFilter={(status) =>
              void navigate({
                search: privacySearch({ tab: 'exports', export_status: status }),
                replace: true,
              })
            }
          />
        ) : tab === 'consents' ? (
          <ConsentsTab
            search={search}
            onFilter={(kind) =>
              void navigate({
                search: privacySearch({ tab: 'consents', consent_kind: kind }),
                replace: true,
              })
            }
          />
        ) : tab === 'retention' ? (
          <RetentionTab />
        ) : tab === 'biometrics' ? (
          <BiometricsTab />
        ) : tab === 'deletions' ? (
          <DeletionsTab
            search={search}
            canErase={holds(ERASE_PERMISSION)}
            onSent={(request) => add([request])}
            onFilter={(status) =>
              void navigate({
                search: privacySearch({ tab: 'deletions', deletion_status: status }),
                replace: true,
              })
            }
          />
        ) : (
          <HoldsTab onSent={(request) => add([request])} />
        )}
      </PrivacyTabs>
    );
  }

  return (
    <>
      <PageHeader
        title={t('admin.legal_holds.page_title')}
        description={t('admin.legal_holds.page_description')}
        crumbs={breadcrumbsFor('/members/privacy')}
      />
      <SentNotices sent={sent} />
      {body}
    </>
  );
}

/** The tabs the admin may open, with arrow keys, Home and End between them (WAI-ARIA tabs). */
function PrivacyTabs({
  open,
  tab,
  onChoose,
  children,
}: {
  open: PrivacyTab[];
  tab: PrivacyTab | null;
  onChoose: (tab: PrivacyTab) => void;
  children: ReactNode;
}) {
  const id = useId();
  const refs = useRef<Partial<Record<PrivacyTab, HTMLButtonElement | null>>>({});
  const focusable = tab ?? open[0];
  const move = (event: KeyboardEvent) => {
    const at = open.indexOf(focusable ?? 'holds');
    const index =
      event.key === 'ArrowRight'
        ? (at + 1) % open.length
        : event.key === 'ArrowLeft'
          ? (at - 1 + open.length) % open.length
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? open.length - 1
              : -1;
    const next = open[index];
    if (!next) return;
    event.preventDefault();
    onChoose(next);
    refs.current[next]?.focus();
  };
  return (
    <>
      <div
        role="tablist"
        aria-label={t('admin.deletions.tabs_label')}
        className="mb-4 flex gap-1 border-b border-border"
      >
        {open.map((value) => (
          <button
            key={value}
            ref={(element) => {
              refs.current[value] = element;
            }}
            type="button"
            role="tab"
            id={`${id}-${value}`}
            aria-selected={tab === value}
            aria-controls={`${id}-panel`}
            tabIndex={focusable === value ? 0 : -1}
            onClick={() => onChoose(value)}
            onKeyDown={move}
            data-testid={`privacy.tab-${value}`}
            className={`-mb-px h-11 border-b-[3px] px-3.5 text-body-sm font-bold ${
              tab === value ? 'border-fg text-fg' : 'border-transparent text-fg-2'
            }`}
          >
            {t(TAB_LABEL[value])}
          </button>
        ))}
      </div>
      <div
        role="tabpanel"
        id={`${id}-panel`}
        {...(tab
          ? { 'aria-labelledby': `${id}-${tab}` }
          : { 'aria-label': t('admin.deletions.tabs_label') })}
      >
        {children}
      </div>
    </>
  );
}

function HoldsTab({
  onSent,
}: {
  onSent: (request: { approval_id: string; expires_at: string }) => void;
}) {
  const search = useValidSearch(Route);
  const navigate = Route.useNavigate();
  const { names } = useAdminNames();
  const [scopeDraft, setScopeDraft] = useState('');
  const [scopeId, setScopeId] = useState<string>();
  const [scopeShown, setScopeShown] = useState(false);
  const [cursors, setCursors] = useCursorStack({ search, scopeId });
  const [placing, setPlacing] = useState(false);
  const cursor = cursors.at(-1);
  const query = useQuery(holdsQuery(holdsQueryOf(search, scopeId, cursor)));

  const setFilter = (next: Record<string, unknown>) =>
    void navigate({ search: privacySearch({ ...search, ...next }), replace: true });

  const columns: DataTableColumn<LegalHold>[] = [
    {
      id: 'ref',
      header: t('admin.legal_holds.column_ref'),
      priority: true,
      cell: (row) => (
        <Link
          to="/members/privacy/holds/$holdId"
          params={{ holdId: row.id }}
          className="font-mono font-bold underline"
          data-testid="holds.ref"
        >
          {row.public_ref}
        </Link>
      ),
    },
    {
      id: 'scope',
      header: t('admin.legal_holds.column_scope'),
      cell: (row) => (
        <span data-testid="holds.scope">
          {scopeLabel(row.scope_kind)}{' '}
          <span className="font-mono text-fg-2">{shortId(row.scope_id)}</span>
        </span>
      ),
    },
    {
      id: 'reason',
      header: t('admin.legal_holds.column_reason'),
      cell: (row) => <span data-testid="holds.reason">{reasonPreview(row.reason)}</span>,
    },
    {
      id: 'reference',
      header: t('admin.legal_holds.column_reference'),
      cell: (row) =>
        row.reference ? (
          <span data-testid="holds.reference">{row.reference}</span>
        ) : (
          <span className="text-fg-2">{t('admin.legal_holds.none')}</span>
        ),
    },
    {
      id: 'requested_by',
      header: t('admin.legal_holds.column_requested_by'),
      cell: (row) => adminName(row.requested_by, names),
    },
    {
      id: 'review',
      header: t('admin.legal_holds.column_review'),
      cell: (row) => (
        <span className="flex flex-wrap items-center gap-1" data-testid="holds.review">
          {formatDay(row.review_at)}
          {reviewOverdue(row) ? (
            <StatusBadge tone="warning">{t('admin.legal_holds.review_overdue')}</StatusBadge>
          ) : null}
        </span>
      ),
    },
    {
      id: 'status',
      header: t('admin.legal_holds.column_status'),
      cell: (row) => {
        const badge = holdBadge(row);
        return (
          <span data-testid="holds.status">
            <StatusBadge
              {...(badge.tone ? { tone: badge.tone } : {})}
              {...(badge.form ? { form: badge.form } : {})}
            >
              {badge.label}
            </StatusBadge>
          </span>
        );
      },
    },
  ];

  const applyScope = () => {
    setScopeShown(true);
    const value = scopeDraft.trim();
    if (value === '') setScopeId(undefined);
    else if (isUuid(value)) setScopeId(value);
  };
  const scopeError =
    scopeShown && scopeDraft.trim() !== '' && !isUuid(scopeDraft)
      ? t('admin.legal_holds.scope_id_error')
      : undefined;
  const page = query.data;
  const rows = page?.items ?? [];

  return (
    <section className="flex flex-col gap-4" aria-labelledby="holds-heading">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="holds-heading" className="text-heading-sm font-bold">
          {t('admin.legal_holds.tab_holds')}
        </h2>
        <Button size="compact" onClick={() => setPlacing(true)} data-testid="holds.place">
          {t('admin.legal_holds.place')}
        </Button>
      </div>
      <div className="flex flex-wrap items-end gap-3" data-testid="holds.filters">
        <Field id="holds-status" label={t('admin.legal_holds.filter_status')}>
          {(control) => (
            <Select
              {...control}
              value={search.status ?? ''}
              onChange={(event) =>
                setFilter({
                  status: (event.target.value || undefined) as LegalHoldStatus | undefined,
                })
              }
              data-testid="holds.filter_status"
            >
              <option value="">{t('admin.legal_holds.filter_any')}</option>
              {LEGAL_HOLD_STATUSES.map((status) => (
                <option key={status} value={status}>
                  {statusLabel(status)}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field id="holds-scope-kind" label={t('admin.legal_holds.filter_scope_kind')}>
          {(control) => (
            <Select
              {...control}
              value={search.scope_kind ?? ''}
              onChange={(event) =>
                setFilter({
                  scope_kind: (event.target.value || undefined) as LegalHoldScope | undefined,
                })
              }
              data-testid="holds.filter_scope_kind"
            >
              <option value="">{t('admin.legal_holds.filter_any')}</option>
              {LEGAL_HOLD_SCOPES.map((scope) => (
                <option key={scope} value={scope}>
                  {scopeLabel(scope)}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <label className="inline-flex min-h-11 items-center gap-2 text-body-sm font-bold">
          <input
            type="checkbox"
            className="size-5"
            checked={search.review_due === true}
            onChange={(event) => setFilter({ review_due: event.target.checked || undefined })}
            data-testid="holds.filter_review_due"
          />
          {t('admin.legal_holds.filter_review_due')}
        </label>
        <form
          className="flex items-end gap-2"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            applyScope();
          }}
        >
          <Field
            id="holds-scope-id"
            label={t('admin.legal_holds.filter_scope_id')}
            hint={t('admin.legal_holds.filter_scope_id_hint')}
            {...(scopeError ? { error: scopeError } : {})}
          >
            {(control) => (
              <TextInput
                {...control}
                value={scopeDraft}
                maxLength={36}
                autoComplete="off"
                className="font-mono"
                onChange={(event) => setScopeDraft(event.target.value)}
                data-testid="holds.filter_scope_id"
              />
            )}
          </Field>
          <Button type="submit" variant="secondary" size="compact" data-testid="holds.find">
            {t('admin.legal_holds.find')}
          </Button>
        </form>
      </div>
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.legal_holds.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : rows.length === 0 ? (
        <div data-testid="holds.empty">
          <EmptyState title={t('admin.legal_holds.empty')} />
        </div>
      ) : (
        <DataTable
          caption={t('admin.legal_holds.caption')}
          columns={columns}
          rows={rows}
          getRowId={(row) => row.id}
          getRowLabel={(row) => row.public_ref}
          labels={dataTableLabels<LegalHold>(HOLDS_PAGE_SIZE)}
          data-testid="holds.table"
          {...(page && (page.next_cursor || cursors.length > 0)
            ? {
                pager: {
                  summary: '',
                  hasPrevious: cursors.length > 0,
                  hasNext: page.next_cursor !== null,
                  onPrevious: () => setCursors((list) => list.slice(0, -1)),
                  onNext: () => {
                    const next = page.next_cursor;
                    if (next) setCursors((list) => [...list, next]);
                  },
                },
              }
            : {})}
        />
      )}
      {placing ? (
        <PlaceHoldDialog
          onClose={() => setPlacing(false)}
          onSent={(request) => {
            setPlacing(false);
            onSent(request);
          }}
        />
      ) : null}
    </section>
  );
}
