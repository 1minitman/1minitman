import { Button, StatusBadge } from '@1minitman/ui-web';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { formatDayTime } from '../auth/format';
import { t, type MessageKey } from '../lib/i18n';
import {
  bulkAllowed,
  isSensitive,
  labelTexts,
  percent,
  type MediaItem,
} from '../lib/media-moderation';
import { SlaCell } from '../review-queue/sla-cell';

// One A13 queue card (P-0891; [ADM A13] list, light/dark, accessibility): the thumbnail the API
// signed for it (the smallest kept rendition, 5 minutes), blurred while "Blur sensitive media" is
// on and moderation labelled it nudity or violence, until the reviewer presses it; then in words
// everything the card shows, so nothing depends on seeing the picture. Voice has no picture: it is
// listened to on its own page and never selected for a bulk decision (rule 20).

const IMAGE_KINDS = new Set(['photo', 'group_avatar', 'chat_image', 'evidence']);

export const mediaKindLabel = (kind: string) => t(`admin.media.kind_${kind}` as MessageKey);
export const faceMatchLabel = (face: string) => t(`admin.media.face_state_${face}` as MessageKey);

function Thumbnail({
  item,
  blurred,
  onReveal,
  onExpired,
}: {
  item: MediaItem;
  blurred: boolean;
  onReveal: () => void;
  onExpired: () => void;
}) {
  // A link that fails asks for a new one once; the same link failing again says so instead.
  const [failed, setFailed] = useState<string | null>(null);
  const frame = 'relative aspect-square w-full overflow-hidden rounded-sm bg-sunken';
  const fail = () => {
    if (failed === item.preview_url) return;
    setFailed(item.preview_url);
    onExpired();
  };
  if (item.preview_url && failed === item.preview_url) {
    return (
      <div className={`${frame} grid place-items-center p-2 text-center text-body-sm text-fg-2`}>
        <span data-testid="media.card_failed">{t('admin.media.thumbnail_failed')}</span>
      </div>
    );
  }
  if (!item.preview_url) {
    return (
      <div className={`${frame} grid place-items-center text-body-sm text-fg-2`}>
        <span data-testid="media.card_processing">{t('admin.media.processing')}</span>
      </div>
    );
  }
  if (!IMAGE_KINDS.has(item.media_kind) && item.media_kind !== 'clip') {
    return (
      <div className={`${frame} grid place-items-center text-body-sm text-fg-2`}>
        <span data-testid="media.card_voice">{t('admin.media.voice_card')}</span>
      </div>
    );
  }
  const visual =
    item.media_kind === 'clip' ? (
      <video
        src={item.preview_url}
        muted
        preload="metadata"
        onError={fail}
        className="size-full object-cover"
        aria-hidden="true"
      />
    ) : (
      <img
        src={item.preview_url}
        alt=""
        onError={fail}
        className="size-full object-cover"
        draggable={false}
        referrerPolicy="no-referrer"
      />
    );
  return (
    <div className={frame}>
      <div className={blurred ? 'size-full scale-110 blur-xl' : 'size-full'}>{visual}</div>
      {blurred ? (
        <button
          type="button"
          onClick={onReveal}
          className="absolute inset-0 grid place-items-center bg-sunken/40 p-2 text-center text-body-sm font-bold"
          data-testid="media.reveal"
        >
          {/* P-1182: the label on its own solid chip; over the blurred picture its contrast
              would depend on the picture. */}
          <span className="rounded-sm bg-bg px-2 py-1 text-fg">{t('admin.media.blurred')}</span>
        </button>
      ) : null}
    </div>
  );
}

export function MediaCard({
  item,
  blur,
  selectable,
  selected,
  onSelect,
  onExpired,
}: {
  item: MediaItem;
  /** "Blur sensitive media" is on. */
  blur: boolean;
  /** The reviewer may decide in bulk (the card's own kind may still refuse). */
  selectable: boolean;
  selected: boolean;
  onSelect: (selected: boolean) => void;
  onExpired: () => void;
}) {
  const [revealed, setRevealed] = useState(false);
  const blurred = blur && !revealed && isSensitive(item.moderation_labels);
  const labels = labelTexts(item.moderation_labels);
  const face = percent(item.face_match_score);
  const ai = percent(item.ai_generated_score);
  const member = item.member.nickname ?? t('admin.media.no_nickname');
  const kind = mediaKindLabel(item.media_kind);
  return (
    <li
      className="flex flex-col gap-2 rounded-md border border-border bg-surface p-3"
      data-testid="media.card"
      data-media-id={item.media_id}
    >
      <Thumbnail
        item={item}
        blurred={blurred}
        onReveal={() => setRevealed(true)}
        onExpired={onExpired}
      />
      <div className="flex items-start justify-between gap-2">
        <span className="font-bold" data-testid="media.card_kind">
          {kind}
        </span>
        {item.colour_filter_detected ? (
          <StatusBadge tone="warning">{t('admin.media.colour_filter')}</StatusBadge>
        ) : null}
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-1 text-body-sm">
        <dt className="text-fg-2">{t('admin.media.labels')}</dt>
        <dd data-testid="media.card_labels">
          {labels.length > 0 ? labels.join(', ') : t('admin.media.no_labels')}
        </dd>
        <dt className="text-fg-2">{t('admin.media.face_match')}</dt>
        <dd data-testid="media.card_face">
          {faceMatchLabel(item.face_match)}
          {face ? ` · ${face}` : ''}
        </dd>
        <dt className="text-fg-2">{t('admin.media.ai_score')}</dt>
        <dd data-testid="media.card_ai">{ai ?? '—'}</dd>
        <dt className="text-fg-2">{t('admin.media.member')}</dt>
        <dd data-testid="media.card_member">
          {member}
          {item.member.country ? ` · ${item.member.country}` : ''}
        </dd>
        <dt className="text-fg-2">{t('admin.media.uploaded')}</dt>
        <dd>{formatDayTime(item.uploaded_at)}</dd>
      </dl>
      <SlaCell dueAt={item.sla_due_at} overdue={false} />
      <div className="mt-auto flex items-center justify-between gap-2">
        {selectable && bulkAllowed(item) ? (
          <label className="inline-flex items-center gap-2 text-body-sm">
            <input
              type="checkbox"
              checked={selected}
              onChange={(event) => onSelect(event.target.checked)}
              data-testid="media.select"
              aria-label={t('admin.media.select', { kind, member })}
            />
            {t('admin.media.select_short')}
          </label>
        ) : selectable ? (
          <span className="text-caption text-fg-2" data-testid="media.no_bulk">
            {t('admin.media.voice_one_at_a_time')}
          </span>
        ) : (
          <span />
        )}
        <Button asChild variant="secondary" size="compact">
          <Link
            to="/safety/media/$mediaId"
            params={{ mediaId: item.media_id }}
            data-testid="media.open"
            aria-label={t('admin.media.open_named', { kind, member })}
          >
            {t('admin.media.open')}
          </Link>
        </Button>
      </div>
    </li>
  );
}
