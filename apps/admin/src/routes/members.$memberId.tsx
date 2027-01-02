import type { Member360Tab } from '@1minitman/contracts';
import { Button, EmptyState, Select, TierBadge } from '@1minitman/ui-web';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { Fragment, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { t, type MessageKey } from '../lib/i18n';
import { tierOf } from '../lib/members';
import {
  sectionsOf,
  tabOf,
  urlExpired,
  visibleTabs,
  TAB_PERMISSIONS,
  type ScreenTab,
} from '../lib/member360';
import { ApiError } from '../lib/problem';
import { member360Query, member360TabQuery } from '../members/member360-queries';
import { useRevealer } from '../members/reveal';
import { BannerBadges, SectionView, type Row, type SectionPage } from '../members/section-view';
import { ModulePlaceholder } from '../shell/module-placeholder';
import { PageHeader } from '../shell/page-header';
import { useOnline } from '../shell/use-online';
import { useWide } from '../shell/use-wide';
import { MemberActions } from '../members/action-dialogs';
import { DuplicateDialog } from '../members/duplicate-dialog';
import { SentNotices, useSent } from '../access/rbac-ui';
import { availableActions } from '../lib/member-actions';
import { useValidSearch } from '../lib/route-search';

// Admin spec A10 `/members/{id}` (MOD-05-ADM-02, P-0689; MOD-05 plan §3.2 A10, §5). The header and
// overview come with `GET /members/{id}` (the API writes `member.view`); each tab is read when it
// is first opened. A tab the admin cannot open is hidden, and a direct `?tab=` for one says which
// permission it needs. Masked values reveal through a reason, then step-up, for the API's window.
// Out of scope, unknown or erased is the API's 404 (rule 2). Actions arrive with A11 (P-0690).

export const Route = createFileRoute('/members/$memberId')({
  validateSearch: (raw: Record<string, unknown>): { tab?: ScreenTab } => {
    const tab = tabOf(raw.tab);
    return tab === 'overview' ? {} : { tab };
  },
  component: Member360Route,
});

const TAB_LABEL = (tab: ScreenTab) =>
  t(`admin.member360.tab_${tab.replace('-', '_')}` as MessageKey);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A member id is a UUID; anything else is a sibling module's path (`/members/privacy`). The page is
 * keyed by the member, so moving to another member drops every revealed value with the old page
 * (review of #666: a reveal must never show on another member's record).
 */
function Member360Route() {
  const { memberId } = Route.useParams();
  return UUID.test(memberId) ? (
    <Member360Page key={memberId} memberId={memberId} />
  ) : (
    <ModulePlaceholder path={`/members/${memberId}`} />
  );
}

function Member360Page({ memberId }: { memberId: string }) {
  const search = useValidSearch(Route);
  const navigate = Route.useNavigate();
  const { holds } = useHolds();
  const online = useOnline();
  const tab = search.tab ?? 'overview';
  const query = useQuery(member360Query(memberId));
  const revealer = useRevealer(memberId);
  const canReveal = holds('users.pii.read') && online;
  const tabs = visibleTabs(holds);
  const wide = useWide();
  // "Resolve duplicate" (P-0696): opened from the Actions menu or an identity link; each opening
  // mounts a fresh dialog.
  const [duplicate, setDuplicate] = useState<{ opening: number; otherId?: string }>({
    opening: 0,
  });
  const [duplicateOpen, setDuplicateOpen] = useState(false);
  // P-1080 (TRX-856): the desktop tabs, for arrow-key focus moves (see `moveTab`).
  const tabRefs = useRef<Partial<Record<ScreenTab, HTMLButtonElement | null>>>({});
  const duplicateSent = useSent();
  const openDuplicate = (otherId?: string) => {
    setDuplicate((current) => ({ opening: current.opening + 1, ...(otherId ? { otherId } : {}) }));
    setDuplicateOpen(true);
  };

  if (query.isPending) return <Loading />;
  if (query.isError) {
    const missing = query.error instanceof ApiError && query.error.problem.status === 404;
    return missing ? (
      <div data-testid="member360.not-found">
        <EmptyState
          title={t('admin.member360.not_found')}
          body={t('admin.member360.not_found_body')}
        />
      </div>
    ) : (
      <LoadFailed
        title={t('admin.member360.load_failed')}
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    );
  }
  const { header, overview } = query.data;
  const memberState = {
    status: header.status,
    live: overview.restrictions.map((item) => ({ id: item.id, kind: item.kind })),
  };
  const canResolve = availableActions(holds, memberState, { wide, online }).includes(
    'resolve_duplicate',
  );
  const choose = (next: ScreenTab) =>
    void navigate({ search: next === 'overview' ? {} : { tab: next }, replace: true });
  // P-1080 (TRX-856): one Tab stop for the strip and arrow keys between the tabs (WAI-ARIA
  // tabs, roving tabindex), the same pattern as the role page's tabs.
  // A `?tab=` the admin may not open shows no tab as selected; the overview keeps the Tab stop.
  const tabStop: ScreenTab = tabs.includes(tab) ? tab : 'overview';
  const moveTab = (event: KeyboardEvent) => {
    const at = tabs.indexOf(tabStop);
    const target =
      event.key === 'ArrowRight'
        ? tabs[(at + 1) % tabs.length]
        : event.key === 'ArrowLeft'
          ? tabs[(at - 1 + tabs.length) % tabs.length]
          : event.key === 'Home'
            ? tabs[0]
            : event.key === 'End'
              ? tabs[tabs.length - 1]
              : undefined;
    if (target === undefined) return;
    event.preventDefault();
    choose(target);
    tabRefs.current[target]?.focus();
  };

  return (
    <>
      <PageHeader
        title={header.nickname ?? t('admin.members.no_nickname')}
        description={`…${header.id.slice(-8)} · ${[header.city_name, header.country].filter(Boolean).join(', ') || '—'}`}
        crumbs={[
          { label: t('admin.nav.group_members') },
          { label: t('admin.members.title'), to: '/members' },
        ]}
        actions={
          <>
            <MemberActions
              memberId={memberId}
              member={memberState}
              wide={wide}
              online={online}
              onResolveDuplicate={() => openDuplicate()}
            />
            <SentNotices sent={duplicateSent.sent} />
            <Button
              variant="ghost"
              size="compact"
              data-testid="member360.refresh"
              onClick={() => void query.refetch()}
            >
              {t('admin.members.refresh')}
            </Button>
          </>
        }
      />
      <div className="mb-4 flex flex-wrap items-center gap-4" data-testid="member360.header">
        {header.photo.url ? (
          <img
            src={header.photo.url}
            alt={t('admin.member360.main_photo')}
            className="size-16 rounded-full object-cover"
            data-testid="member360.header-photo"
          />
        ) : (
          <span
            role="img"
            aria-label={t(
              header.has_photo ? 'admin.member360.photo_processing' : 'admin.members.no_photo',
            )}
            className="inline-block size-16 rounded-full border border-line"
          />
        )}
        <div className="flex flex-col gap-1">
          <span className="text-body-sm">
            {header.age !== null ? t('admin.member360.age', { age: header.age }) : '—'} ·{' '}
            <TierBadge tier={tierOf({ plan: header.plan as 'free', verified: header.is_verified })}>
              {header.plan}
            </TierBadge>{' '}
            · {header.status}
          </span>
          <span className="text-body-sm text-fg-2">
            {t('admin.member360.member_since', { day: header.member_since.slice(0, 10) })} ·{' '}
            {t('admin.member360.last_active', { day: header.last_active_at?.slice(0, 10) ?? '—' })}
          </span>
          <BannerBadges banners={header.banners} />
        </div>
      </div>
      {revealer.dialog}
      {duplicate.opening > 0 ? (
        <DuplicateDialog
          key={duplicate.opening}
          self={{ id: header.id, nickname: header.nickname }}
          open={duplicateOpen}
          {...(duplicate.otherId ? { initialOtherId: duplicate.otherId } : {})}
          onOpenChange={setDuplicateOpen}
          onSent={duplicateSent.add}
        />
      ) : null}
      <div className="mb-4 lg:hidden">
        <Select
          aria-label={t('admin.member360.tabs')}
          value={tab}
          onChange={(event) => choose(tabOf(event.target.value))}
          data-testid="member360.tab-select"
        >
          {tabs.map((item) => (
            <option key={item} value={item}>
              {TAB_LABEL(item)}
            </option>
          ))}
        </Select>
      </div>
      <div
        role="tablist"
        aria-label={t('admin.member360.tabs')}
        className="mb-4 hidden flex-wrap gap-1 lg:flex"
      >
        {tabs.map((item) => (
          <Button
            key={item}
            ref={(element) => {
              tabRefs.current[item] = element;
            }}
            role="tab"
            id={`tab-${item}`}
            aria-selected={item === tab}
            aria-controls="member360-panel"
            tabIndex={item === tabStop ? 0 : -1}
            variant={item === tab ? 'primary' : 'ghost'}
            size="compact"
            onClick={() => choose(item)}
            onKeyDown={moveTab}
            data-testid={`member360.tab-${item}`}
          >
            {TAB_LABEL(item)}
          </Button>
        ))}
      </div>
      <div
        role="tabpanel"
        id="member360-panel"
        aria-labelledby={`tab-${tab}`}
        data-testid="member360.panel"
      >
        <h2 className="mb-3 text-heading-md font-bold">{TAB_LABEL(tab)}</h2>
        {tab === 'overview' ? (
          <OverviewPanel overview={overview} reveal={revealer.control} canReveal={canReveal} />
        ) : !holds(TAB_PERMISSIONS[tab]) ? (
          <div data-testid="member360.no-access">
            <EmptyState
              title={t('admin.member360.tab_no_access')}
              body={t('admin.member360.tab_no_access_body', { permission: TAB_PERMISSIONS[tab] })}
            />
          </div>
        ) : (
          <TabPanel
            memberId={memberId}
            tab={tab}
            reveal={revealer.control}
            canReveal={canReveal}
            {...(canResolve ? { onResolveDuplicate: openDuplicate } : {})}
            relatedAccounts={holds('cases.read')}
          />
        )}
      </div>
    </>
  );
}

function OverviewPanel({
  overview,
  reveal,
  canReveal,
}: {
  overview: Parameters<typeof SectionView>[0] extends never
    ? never
    : Record<string, unknown> & {
        summary: Row;
        restrictions: Row[];
        timeline: Row[];
      };
  reveal: Parameters<typeof SectionView>[0]['reveal'];
  canReveal: boolean;
}) {
  const { summary, restrictions, timeline, ...rest } = overview;
  const sections: [string, SectionPage][] = [
    ['summary', { items: [summary], next_cursor: null }],
    ['standing', { items: [rest as Row], next_cursor: null }],
    ['restrictions', { items: restrictions, next_cursor: null }],
    ['timeline', { items: timeline, next_cursor: null }],
  ];
  return (
    <>
      {sections.map(([section, page]) => (
        <SectionView
          key={section}
          tab="overview"
          section={section}
          page={page}
          reveal={reveal}
          canReveal={canReveal}
        />
      ))}
    </>
  );
}

function TabPanel({
  memberId,
  tab,
  reveal,
  canReveal,
  onResolveDuplicate,
  relatedAccounts = false,
}: {
  memberId: string;
  tab: Member360Tab;
  reveal: Parameters<typeof SectionView>[0]['reveal'];
  canReveal: boolean;
  /** An identity link whose other account is shown opens "Resolve duplicate" with it (P-0696). */
  onResolveDuplicate?: (otherId: string) => void;
  /** The identity links lead to A17's related accounts, where each is reviewed (P-0795). */
  relatedAccounts?: boolean;
}) {
  const queryClient = useQueryClient();
  const query = useQuery(member360TabQuery(memberId, tab));
  // Pages loaded with "Load more" belong to one read of the tab; a fresh read drops them.
  const [extra, setExtra] = useState<{ at: number; pages: Record<string, SectionPage> }>({
    at: 0,
    pages: {},
  });
  const more = extra.at === query.dataUpdatedAt ? extra.pages : {};
  const [loading, setLoading] = useState<string | undefined>();

  // A signed media URL lives 5 minutes: once one has expired, the tab is read again for fresh ones.
  const expires = tab === 'media' || tab === 'prompts';
  useEffect(() => {
    if (!expires || !query.data) return;
    const timer = setInterval(() => {
      const text = JSON.stringify(query.data);
      const times = [...text.matchAll(/"url_expires_at":"([^"]+)"/g)].map((match) => match[1]!);
      if (times.some((at) => urlExpired(at, Date.now()))) void query.refetch();
    }, 15_000);
    return () => clearInterval(timer);
  }, [expires, query]);

  if (query.isPending) return <Loading />;
  if (query.isError) {
    return (
      <LoadFailed
        title={t('admin.member360.load_failed')}
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    );
  }
  const sections = query.data.sections as Record<string, SectionPage>;
  const loadMore = async (section: string, cursor: string) => {
    setLoading(section);
    try {
      const next = await queryClient.fetchQuery(
        member360TabQuery(memberId, tab, { section, cursor }),
      );
      const page = (next.sections as Record<string, SectionPage>)[section];
      if (page) {
        setExtra((current) => {
          const pages = current.at === query.dataUpdatedAt ? current.pages : {};
          const shown = pages[section] ?? sections[section]!;
          return {
            at: query.dataUpdatedAt,
            pages: {
              ...pages,
              [section]: { items: [...shown.items, ...page.items], next_cursor: page.next_cursor },
            },
          };
        });
      }
    } finally {
      setLoading(undefined);
    }
  };
  return (
    <>
      {sectionsOf(tab).map((section) => {
        const page = more[section] ?? sections[section];
        if (!page) return null;
        return (
          <Fragment key={section}>
            {section === 'legal_holds' ? (
              // P-1464 (TRX-1239): the whole hold (reason, reference, approvals) is on A36's Holds
              // tab, its default; the member's id is not put in the address.
              <p className="mb-2 text-body-sm">
                <Link
                  to="/members/privacy"
                  className="font-bold underline"
                  data-testid="member360.legal_holds_link"
                >
                  {t('admin.member360.legal_holds_open')}
                </Link>
              </p>
            ) : null}
            {section === 'identity_links' && relatedAccounts ? (
              <p className="mb-2 text-body-sm">
                <Link
                  to="/safety/risk"
                  search={{ tab: 'links', user: memberId }}
                  className="font-bold underline"
                  data-testid="member360.related_accounts"
                >
                  {t('admin.member360.related_accounts')}
                </Link>
              </p>
            ) : null}
            <SectionView
              tab={tab}
              section={section}
              page={page}
              reveal={reveal}
              canReveal={canReveal}
              loadingMore={loading === section}
              {...(section === 'identity_links' && onResolveDuplicate
                ? {
                    rowAction: (row: Row) =>
                      typeof row.other_user_id === 'string' ? (
                        <Button
                          variant="secondary"
                          size="compact"
                          className="mt-2"
                          onClick={() => onResolveDuplicate(row.other_user_id as string)}
                          data-testid="member360.resolve_duplicate"
                        >
                          {t('admin.member_actions.action_resolve_duplicate')}
                        </Button>
                      ) : null,
                  }
                : {})}
              onMore={
                page.next_cursor ? () => void loadMore(section, page.next_cursor!) : undefined
              }
            />
          </Fragment>
        );
      })}
    </>
  );
}
