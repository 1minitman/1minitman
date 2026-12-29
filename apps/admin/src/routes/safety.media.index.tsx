import { MEDIA_KINDS, MODERATION_TABS } from '@1minitman/contracts';
import { Button, EmptyState, Notice, Select, TextInput } from '@1minitman/ui-web';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { t, type MessageKey } from '../lib/i18n';
import {
  FACE_MATCH_STATES,
  BULK_MAX,
  bulkAllowed,
  isMediaFiltered,
  mediaSearch,
  tabOf,
  type MediaItem,
  type MediaSearch,
  type ModerationTab,
  type PromptItem,
} from '../lib/media-moderation';
import { useCursorStack } from '../lib/cursor-stack';
import { useValidSearch } from '../lib/route-search';
import { useModerationActions, type ModerationOutcome } from '../safety/media-actions';
import { MediaCard, mediaKindLabel } from '../safety/media-card';
import { MediaDecisionDialog } from '../safety/media-decision-dialog';
import { mediaQueueQuery, rejectReasonsQuery } from '../safety/media-queries';
import { PromptRow } from '../safety/prompt-row';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';
import { useReviewLive } from '../safety/review-live';

// Admin spec A13 `/safety/media` (MOD-04-ADM-01, P-0891; MOD-04 plan rules 16–21): Flagged media,
// Face-match reviews, Prompts and Group avatars, oldest first as the API orders them, filtered by
// kind, label and country in the URL. Media are cards with the API's 5-minute thumbnail, blurred
// for nudity or violence until pressed while "Blur sensitive media" is on (the default), and the
// labels and scores in words. Approve selected / Reject selected decide up to 50 media at once,
// never voice (rule 20); the API writes one ledger row each. Needs media.moderate (the shell
// refuses the route without it).

export const Route = createFileRoute('/safety/media/')({
  validateSearch: mediaSearch,
  component: MediaQueue,
});

const COUNTRY = /^[A-Z]{2}$/;
const LABEL = /^[a-z0-9_.-]{1,60}$/;

const refusalKey = (outcome: ModerationOutcome): MessageKey | null => {
  if (outcome.kind !== 'refused') return null;
  if (outcome.why === 'already_claimed') return 'admin.media.bulk_refused_claimed';
  if (outcome.why === 'validation' && outcome.paths.includes('media_ids')) {
    return 'admin.media.bulk_refused_limit';
  }
  if (outcome.why === 'illegal_state' || outcome.why === 'media_not_ready') {
    return 'admin.media.bulk_refused_state';
  }
  return 'admin.media.refused_other';
};

function MediaQueue() {
  const navigate = Route.useNavigate();
  const search = useValidSearch(Route);
  const tab = tabOf(search);
  const [cursors, setCursors] = useCursorStack(search);
  const cursor = cursors.at(-1);
  const live = useReviewLive('media');
  const query = useQuery({
    ...mediaQueueQuery(search, cursor, live),
    placeholderData: keepPreviousData,
  });
  const reasons = useQuery(rejectReasonsQuery());
  const actions = useModerationActions();
  const [blur, setBlur] = useState(true);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [bulk, setBulk] = useState<'approve' | 'reject' | null>(null);
  const [bulkRefusal, setBulkRefusal] = useState<MessageKey | null>(null);
  const [label, setLabel] = useState(search.label ?? '');
  const [country, setCountry] = useState(search.country ?? '');
  // P-1235: Back/Forward changes the URL without remounting; the fields follow it, from page 1.
  const [shownFor, setShownFor] = useState({ label: search.label, country: search.country });
  if (shownFor.label !== search.label || shownFor.country !== search.country) {
    setShownFor({ label: search.label, country: search.country });
    setLabel(search.label ?? '');
    setCountry(search.country ?? '');
    setSelected(new Set());
    setBulkRefusal(null);
  }

  const go = (next: MediaSearch) => {
    setCursors([]);
    setSelected(new Set());
    setBulkRefusal(null);
    void navigate({ search: mediaSearch(next as Record<string, unknown>), replace: true });
  };
  const setFilter = (
    key: 'kind' | 'label' | 'country' | 'face_match' | 'uploaded_from' | 'uploaded_to',
    value: string,
  ) => {
    const next: Record<string, unknown> = { ...search };
    if (value === '') delete next[key];
    else next[key] = value;
    go(next as MediaSearch);
  };

  const items = query.data?.items ?? [];
  const media = items.filter((item): item is MediaItem => item.type === 'media');
  const prompts = items.filter((item): item is PromptItem => item.type === 'prompt');
  const page = query.data;
  const chosen = media.filter((item) => selected.has(item.media_id) && bulkAllowed(item));

  const toggle = (id: string, on: boolean) =>
    setSelected((current) => {
      const next = new Set(current);
      if (on && next.size < BULK_MAX) next.add(id);
      else next.delete(id);
      return next;
    });

  const sendBulk = async (reason: string, code?: string) => {
    if (!bulk) return;
    const outcome = await actions.bulkDecide(
      bulk,
      chosen.map((item) => item.media_id),
      reason,
      code,
    );
    if (outcome.kind === 'done') {
      setBulk(null);
      setSelected(new Set());
      setBulkRefusal(null);
    } else {
      setBulkRefusal(refusalKey(outcome));
    }
  };

  const tabs = (
    <nav aria-label={t('admin.media.tabs')} className="mb-4 flex flex-wrap gap-2">
      {MODERATION_TABS.map((name: ModerationTab) => (
        <Button key={name} asChild variant={name === tab ? 'primary' : 'secondary'} size="compact">
          <Link
            to="/safety/media"
            search={name === 'media' ? {} : { tab: name }}
            aria-current={name === tab ? 'page' : undefined}
            data-testid={`media.tab_${name}`}
            onClick={() => {
              setCursors([]);
              setSelected(new Set());
            }}
          >
            {t(`admin.media.tab_${name}` as MessageKey)}
          </Link>
        </Button>
      ))}
    </nav>
  );

  const filters =
    tab === 'group_avatars' ? null : (
      <div className="mb-4 flex flex-wrap items-end gap-4">
        {tab !== 'prompts' ? (
          <label className="inline-flex items-center gap-2 text-body-sm font-bold">
            {t('admin.media.filter_kind')}
            <Select
              value={search.kind ?? ''}
              frameClassName="w-44"
              data-testid="media.kind_filter"
              onChange={(event) => setFilter('kind', event.target.value)}
            >
              <option value="">{t('admin.cases.any')}</option>
              {MEDIA_KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {mediaKindLabel(kind)}
                </option>
              ))}
            </Select>
          </label>
        ) : null}
        {tab !== 'prompts' ? (
          <label className="inline-flex items-center gap-2 text-body-sm font-bold">
            {t('admin.media.filter_face_match')}
            <Select
              value={search.face_match ?? ''}
              frameClassName="w-44"
              data-testid="media.face_match_filter"
              onChange={(event) => setFilter('face_match', event.target.value)}
            >
              <option value="">{t('admin.cases.any')}</option>
              {FACE_MATCH_STATES.map((state) => (
                <option key={state} value={state}>
                  {t(`admin.media.face_state_${state}` as MessageKey)}
                </option>
              ))}
            </Select>
          </label>
        ) : null}
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.media.filter_uploaded_from')}
          <TextInput
            type="date"
            value={search.uploaded_from ?? ''}
            frameClassName="w-40"
            onChange={(event) => setFilter('uploaded_from', event.target.value)}
            data-testid="media.uploaded_from_filter"
          />
        </label>
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.media.filter_uploaded_to')}
          <TextInput
            type="date"
            value={search.uploaded_to ?? ''}
            frameClassName="w-40"
            onChange={(event) => setFilter('uploaded_to', event.target.value)}
            data-testid="media.uploaded_to_filter"
          />
        </label>
        <form
          className="inline-flex items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const nextLabel = label.trim().toLowerCase();
            const nextCountry = country.trim().toUpperCase();
            const next: Record<string, unknown> = { ...search };
            if (LABEL.test(nextLabel)) next.label = nextLabel;
            else delete next.label;
            if (COUNTRY.test(nextCountry)) next.country = nextCountry;
            else delete next.country;
            go(next as MediaSearch);
          }}
        >
          <label className="inline-flex items-center gap-2 text-body-sm font-bold">
            {t('admin.media.filter_label')}
            <TextInput
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              frameClassName="w-36"
              maxLength={60}
              data-testid="media.label_filter"
            />
          </label>
          <label className="inline-flex items-center gap-2 text-body-sm font-bold">
            {t('admin.media.filter_country')}
            <TextInput
              value={country}
              onChange={(event) => setCountry(event.target.value)}
              frameClassName="w-20"
              maxLength={2}
              data-testid="media.country_filter"
            />
          </label>
          <Button type="submit" variant="secondary" size="compact" data-testid="media.apply">
            {t('admin.media.apply')}
          </Button>
        </form>
        {tab !== 'prompts' ? (
          <label className="inline-flex items-center gap-2 text-body-sm font-bold">
            <input
              type="checkbox"
              checked={blur}
              onChange={(event) => setBlur(event.target.checked)}
              data-testid="media.blur"
            />
            {t('admin.media.blur_toggle')}
          </label>
        ) : null}
      </div>
    );

  const bulkBar =
    tab === 'media' || tab === 'face_match' ? (
      <div
        className="sticky top-0 z-10 mb-4 flex flex-wrap items-center gap-3 rounded-md border border-border bg-bg p-3"
        data-testid="media.bulk"
      >
        <span className="text-body-sm" aria-live="polite" data-testid="media.selected_count">
          {t('admin.media.selected', { count: chosen.length, max: BULK_MAX })}
        </span>
        <Button
          size="compact"
          disabled={chosen.length === 0}
          onClick={() => setBulk('approve')}
          data-testid="media.bulk_approve"
        >
          {t('admin.media.approve_selected')}
        </Button>
        <Button
          size="compact"
          variant="destructive"
          disabled={chosen.length === 0}
          onClick={() => setBulk('reject')}
          data-testid="media.bulk_reject"
        >
          {t('admin.media.reject_selected')}
        </Button>
        {chosen.length > 0 ? (
          <Button
            size="compact"
            variant="ghost"
            onClick={() => setSelected(new Set())}
            data-testid="media.clear"
          >
            {t('admin.media.clear_selection')}
          </Button>
        ) : null}
      </div>
    ) : null;

  const body = () => {
    if (tab === 'group_avatars') {
      return (
        <div data-testid="media.group_avatars">
          <EmptyState
            title={t('admin.media.group_avatars_empty')}
            body={t('admin.media.group_avatars_note')}
          />
        </div>
      );
    }
    if (query.isPending) return <Loading />;
    if (query.isError) {
      return (
        <LoadFailed
          title={t('admin.media.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      );
    }
    if (items.length === 0) {
      return (
        <div data-testid="media.empty">
          <EmptyState
            title={t(isMediaFiltered(search) ? 'admin.media.empty_filtered' : 'admin.media.empty')}
          />
        </div>
      );
    }
    if (tab === 'prompts') {
      return (
        <ul className="flex flex-col gap-3" aria-label={t('admin.media.tab_prompts')}>
          {prompts.map((item) => (
            <PromptRow
              key={item.answer_id}
              item={item}
              reasons={reasons.data ?? []}
              reasonsLoading={reasons.isPending}
              actions={actions}
            />
          ))}
        </ul>
      );
    }
    return (
      <ul
        className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"
        aria-label={t(`admin.media.tab_${tab}` as MessageKey)}
        data-testid="media.grid"
      >
        {media.map((item) => (
          <MediaCard
            key={`${item.case_id}`}
            item={item}
            blur={blur}
            selectable
            selected={selected.has(item.media_id)}
            onSelect={(on) => toggle(item.media_id, on)}
            onExpired={() => void query.refetch()}
          />
        ))}
      </ul>
    );
  };

  return (
    <>
      <PageHeader
        title={t('admin.media.title')}
        description={t('admin.media.description')}
        crumbs={breadcrumbsFor('/safety/media')}
      />
      {tabs}
      {filters}
      {bulkBar}
      {bulkRefusal ? (
        <div className="mb-4" data-testid="media.bulk_refused">
          <Notice live tone="warning" title={t(bulkRefusal)} />
        </div>
      ) : null}
      {body()}
      {page && tab !== 'group_avatars' && (page.next_cursor || cursors.length > 0) ? (
        <div className="mt-4 flex gap-2">
          <Button
            variant="secondary"
            size="compact"
            disabled={cursors.length === 0}
            onClick={() => setCursors((list) => list.slice(0, -1))}
            data-testid="media.previous"
          >
            {t('admin.media.previous_page')}
          </Button>
          <Button
            variant="secondary"
            size="compact"
            disabled={page.next_cursor === null}
            onClick={() => page.next_cursor && setCursors((list) => [...list, page.next_cursor!])}
            data-testid="media.next"
          >
            {t('admin.media.next_page')}
          </Button>
        </div>
      ) : null}
      <MediaDecisionDialog
        open={bulk !== null}
        title={t(
          bulk === 'reject' ? 'admin.media.bulk_reject_title' : 'admin.media.bulk_approve_title',
          { count: chosen.length },
        )}
        confirmLabel={t(
          bulk === 'reject' ? 'admin.media.reject_selected' : 'admin.media.approve_selected',
        )}
        {...(bulk === 'reject'
          ? { reasons: reasons.data ?? [], reasonsLoading: reasons.isPending }
          : {})}
        busy={actions.busy}
        notice={bulkRefusal ? <Notice live tone="warning" title={t(bulkRefusal)} /> : undefined}
        onConfirm={(reason, code) => void sendBulk(reason, code)}
        onClose={() => {
          setBulk(null);
          setBulkRefusal(null);
        }}
        testId="media.bulk_dialog"
      />
    </>
  );
}
