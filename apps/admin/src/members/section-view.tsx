import { Button, EmptyState, StatusBadge } from '@1minitman/ui-web';
import type { ReactNode } from 'react';
import { deletionView } from '../lib/deletion-state';
import { t } from '../lib/i18n';
import {
  holdBadge,
  scopeLabel,
  type LegalHoldScope,
  type LegalHoldStatus,
} from '../lib/legal-holds';
import {
  cellOf,
  revealTargetOf,
  shownFields,
  type RevealTarget,
  type ScreenTab,
} from '../lib/member360';

// One A10 section (MOD-05-ADM-02, P-0689): the rows the API sent, every field it sent and
// nothing else (rule 6: each tab's strict schema decides the fields). Masked fields that have a
// reveal get the control; media carry their signed rendition (P-0674); a voice answer plays with
// the keyboard and always shows its transcript (ADM A10 checklist).

export type Row = Record<string, unknown>;
export interface SectionPage {
  items: Row[];
  next_cursor: string | null;
}

export type RevealControl = (props: {
  revealKey: string;
  masked: string;
  target: RevealTarget;
  rowId?: string;
  label: string;
  canReveal: boolean;
}) => ReactNode;

const label = (field: string) => field.replace(/_/g, ' ');

const CellView = ({ value }: { value: unknown }) => {
  const cell = cellOf(value);
  switch (cell.kind) {
    case 'empty':
      return <span className="text-fg-2">—</span>;
    case 'flag':
      return <>{t(cell.value ? 'admin.members.yes' : 'admin.members.no')}</>;
    case 'time':
      return (
        <time dateTime={cell.iso} className="tabular-nums">
          {cell.text} UTC
        </time>
      );
    case 'list':
      return <>{cell.items.length === 0 ? '—' : cell.items.join(', ')}</>;
    case 'pairs':
      return (
        <dl className="grid grid-cols-[auto_1fr] gap-x-2">
          {cell.pairs.map(([key, item]) => (
            <div key={key} className="contents">
              <dt className="text-fg-2">{label(key)}</dt>
              <dd className="break-all">{item}</dd>
            </div>
          ))}
        </dl>
      );
    default:
      return <span className="break-all">{cell.text}</span>;
  }
};

/** A photo or clip's processed rendition, or a placeholder while there is none. */
const MediaPreview = ({ row }: { row: Row }) => {
  const url = typeof row.url === 'string' ? row.url : null;
  if (!url) {
    return (
      <span className="text-body-sm text-fg-2" data-testid="member360.no-preview">
        {t('admin.member360.no_preview')}
      </span>
    );
  }
  return row.kind === 'clip' ? (
    <video
      src={url}
      controls
      preload="none"
      className="max-h-40 rounded-sm"
      data-testid="member360.clip"
    />
  ) : (
    <img
      src={url}
      alt={t('admin.member360.photo_alt', { position: String(row.position ?? '') })}
      className="max-h-40 rounded-sm"
      data-testid="member360.photo"
    />
  );
};

/** A voice answer: native controls (keyboard included) and the transcript, always shown. */
const VoiceAnswer = ({ voice, transcript }: { voice: Row; transcript: unknown }) => (
  <div className="flex flex-col gap-1" data-testid="member360.voice">
    {typeof voice.url === 'string' ? (
      <audio
        src={voice.url}
        controls
        preload="none"
        aria-label={t('admin.member360.voice_label')}
      />
    ) : (
      <span className="text-body-sm text-fg-2">{t('admin.member360.no_preview')}</span>
    )}
    <p className="text-body-sm">
      <span className="font-bold">{t('admin.member360.transcript')}: </span>
      {typeof transcript === 'string' && transcript !== '' ? transcript : '—'}
    </p>
  </div>
);

export function SectionView({
  tab,
  section,
  page,
  reveal,
  canReveal,
  onMore,
  loadingMore,
  rowAction,
}: {
  tab: ScreenTab;
  section: string;
  page: SectionPage;
  reveal: RevealControl;
  canReveal: boolean;
  onMore?: () => void;
  loadingMore?: boolean;
  /** A control under a row (an identity link's "Resolve duplicate", P-0696), or nothing. */
  rowAction?: (row: Row) => ReactNode;
}) {
  const heading = label(section);
  return (
    <section
      aria-labelledby={`section-${tab}-${section}`}
      className="mb-6"
      data-testid={`member360.section-${section}`}
    >
      <h3 id={`section-${tab}-${section}`} className="mb-2 text-heading-sm font-bold capitalize">
        {heading}
      </h3>
      {page.items.length === 0 ? (
        <EmptyState title={t('admin.member360.section_empty', { section: heading })} />
      ) : (
        <ul className="flex flex-col gap-3">
          {page.items.map((row, index) => {
            const rowId =
              typeof row.id === 'string'
                ? row.id
                : typeof row.media_id === 'string'
                  ? row.media_id
                  : undefined;
            return (
              <li
                key={rowId ?? index}
                className="rounded-md border border-line p-3"
                data-testid="member360.row"
              >
                {tab === 'media' ? <MediaPreview row={row} /> : null}
                <dl className="grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-[minmax(10rem,auto)_1fr]">
                  {shownFields(row).map((field) => {
                    const value = row[field];
                    const target = revealTargetOf(tab, section, field);
                    let shown: ReactNode;
                    if (tab === 'data-requests' && section === 'deletions' && field === 'status') {
                      // P-1417: executed with storage objects left reads "erasing", never done.
                      const view = deletionView(row);
                      shown = (
                        <span data-testid="member360.deletion-state" data-state={view.state ?? ''}>
                          <StatusBadge tone={view.tone} form={view.form}>
                            {view.label}
                          </StatusBadge>
                        </span>
                      );
                    } else if (
                      tab === 'data-requests' &&
                      section === 'legal_holds' &&
                      field === 'status' &&
                      typeof value === 'string'
                    ) {
                      // P-1464: the hold's state as A36 words it.
                      const badge = holdBadge({
                        status: value as LegalHoldStatus,
                        approval_expired: false,
                      });
                      shown = (
                        <span data-testid="member360.hold-status" data-status={value}>
                          <StatusBadge
                            {...(badge.tone ? { tone: badge.tone } : {})}
                            {...(badge.form ? { form: badge.form } : {})}
                          >
                            {badge.label}
                          </StatusBadge>
                        </span>
                      );
                    } else if (
                      tab === 'data-requests' &&
                      section === 'legal_holds' &&
                      field === 'scope_kind' &&
                      typeof value === 'string'
                    ) {
                      shown = (
                        <span data-testid="member360.hold-scope">
                          {scopeLabel(value as LegalHoldScope)}
                        </span>
                      );
                    } else if (
                      tab === 'prompts' &&
                      field === 'voice' &&
                      value &&
                      typeof value === 'object'
                    ) {
                      shown = <VoiceAnswer voice={value as Row} transcript={row.transcript} />;
                    } else if (target && (typeof value === 'string' || typeof value === 'number')) {
                      shown = reveal({
                        revealKey: `${tab}/${section}/${rowId ?? index}/${field}`,
                        masked: String(value),
                        target,
                        ...(target.kind === 'member' ? {} : rowId ? { rowId } : {}),
                        label: label(target.field),
                        canReveal,
                      });
                    } else {
                      shown = <CellView value={value} />;
                    }
                    return (
                      <div key={field} className="contents">
                        <dt className="text-body-sm text-fg-2">{label(field)}</dt>
                        <dd className="text-body-sm">{shown}</dd>
                      </div>
                    );
                  })}
                </dl>
                {rowAction ? rowAction(row) : null}
              </li>
            );
          })}
        </ul>
      )}
      {page.next_cursor && onMore ? (
        <Button
          variant="secondary"
          size="compact"
          className="mt-2"
          loading={loadingMore ?? false}
          onClick={onMore}
          data-testid={`member360.more-${section}`}
        >
          {t('admin.member360.load_more')}
        </Button>
      ) : null}
      {tab === 'safety' && section === 'blocks' ? (
        <p className="mt-1 text-body-sm text-fg-2">{t('admin.member360.blocks_note')}</p>
      ) : null}
    </section>
  );
}

/** The header's banners, most severe first, as the API ordered them. */
export const BannerBadges = ({
  banners,
}: {
  banners: { kind: string; until: string | null }[];
}) => (
  <span className="flex flex-wrap gap-2" data-testid="member360.banners">
    {banners.map((banner) => (
      <StatusBadge
        key={banner.kind}
        tone={banner.kind === 'banned' || banner.kind === 'suspended' ? 'error' : 'warning'}
      >
        {t(`admin.member360.banner_${banner.kind}` as 'admin.member360.banner_banned')}
        {banner.until ? ` · ${banner.until.slice(0, 10)}` : ''}
      </StatusBadge>
    ))}
  </span>
);
