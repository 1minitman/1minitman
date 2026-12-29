import { Button, MediaViewer, Notice, StatusBadge, VoiceNote } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { t, type MessageKey } from '../lib/i18n';
import { mediaViewerLabels, voiceNoteLabels } from '../lib/labels';
import {
  approveBlock,
  claimState,
  decideBody,
  isSensitive,
  labelTexts,
  needsFaceDecision,
  percent,
  type ApproveBlock,
  type MediaDecision,
  type MediaDetail,
} from '../lib/media-moderation';
import { problemOf } from '../lib/problem';
import { useModerationActions, type ModerationOutcome } from '../safety/media-actions';
import { faceMatchLabel, mediaKindLabel } from '../safety/media-card';
import { MediaDecisionDialog } from '../safety/media-decision-dialog';
import { mediaDetailQuery, rejectReasonsQuery } from '../safety/media-queries';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A13 `/safety/media/:media_id` (MOD-04-ADM-01, P-0891; rules 16–21): the reviewed
// rendition (a 5-minute link, read again when it runs out; "still processing" while there is
// none), blurred for nudity or violence until pressed; the labels and scores in words; the open
// cases and the moderation history. Claim or release the cases; decide: Approve (with Match or
// No match on a manual face review), Reject (the reason the member is told), Hide (a main photo
// hides the profile instead), Escalate. What the database would refuse is said before sending.

export const Route = createFileRoute('/safety/media/$mediaId')({ component: MediaPage });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IMAGE_KINDS = new Set(['photo', 'group_avatar', 'chat_image', 'evidence']);
const VOICE_KINDS = new Set(['voice_prompt', 'voice_intro', 'chat_voice']);

const BLOCK_KEYS: Record<ApproveBlock, MessageKey> = {
  processing: 'admin.media.block_processing',
  face: 'admin.media.block_face',
  colour: 'admin.media.block_colour',
  deleted: 'admin.media.block_deleted',
};

const refusalKey = (outcome: ModerationOutcome): MessageKey | null => {
  if (outcome.kind !== 'refused') return null;
  switch (outcome.why) {
    case 'already_claimed':
      return 'admin.media.refused_claimed';
    case 'media_not_ready':
      return 'admin.media.block_processing';
    case 'illegal_state':
      return 'admin.media.refused_state';
    case 'not_found':
      return 'admin.media.not_found';
    default:
      return 'admin.media.refused_other';
  }
};

function Preview({ media, onExpired }: { media: MediaDetail; onExpired: () => void }) {
  const [revealed, setRevealed] = useState(false);
  if (!media.preview) {
    return (
      <div data-testid="media.preview_processing">
        <Notice tone="info" title={t('admin.media.processing')} />
      </div>
    );
  }
  const kind = mediaKindLabel(media.media_kind);
  if (VOICE_KINDS.has(media.media_kind)) {
    return (
      <VoiceNote
        src={media.preview.url}
        durationSeconds={
          media.duration_ms === null ? undefined : Math.round(media.duration_ms / 1000)
        }
        labels={voiceNoteLabels(kind)}
      />
    );
  }
  const blurred = !revealed && isSensitive(media.moderation_labels);
  const visual = IMAGE_KINDS.has(media.media_kind) ? (
    <MediaViewer
      photos={[{ id: media.media_id, src: media.preview.url, alt: kind }]}
      labels={mediaViewerLabels(kind)}
      onReload={onExpired}
    />
  ) : (
    // A clip: the reviewer plays it; it never starts on its own.
    <video
      src={media.preview.url}
      controls
      preload="metadata"
      onError={onExpired}
      className="aspect-[4/5] w-full rounded-sm bg-sunken"
      aria-label={kind}
    />
  );
  return (
    <div className="relative max-w-md" data-testid="media.preview">
      <div className={blurred ? 'pointer-events-none blur-xl' : undefined} aria-hidden={blurred}>
        {visual}
      </div>
      {blurred ? (
        <button
          type="button"
          onClick={() => setRevealed(true)}
          className="absolute inset-0 grid place-items-center bg-sunken/40 p-4 text-center font-bold"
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

function MediaPage() {
  const { mediaId } = Route.useParams();
  const valid = UUID.test(mediaId);
  const { me } = useHolds();
  const query = useQuery({ ...mediaDetailQuery(mediaId), enabled: valid });
  const reasons = useQuery(rejectReasonsQuery());
  const actions = useModerationActions();
  const [open, setOpen] = useState<MediaDecision | null>(null);
  const [face, setFace] = useState<'match' | 'no_match' | undefined>();
  const [refusal, setRefusal] = useState<MessageKey | null>(null);
  const crumbs = (label: string) => [
    ...breadcrumbsFor('/safety/media').map((crumb) =>
      crumb.to ? crumb : { ...crumb, to: '/safety/media' },
    ),
    { label },
  ];
  const header = (title: string) => <PageHeader title={title} crumbs={crumbs(title)} />;

  if (!valid || (query.isError && problemOf(query.error).reason === 'not_found')) {
    return (
      <>
        {header(t('admin.media.media'))}
        <div data-testid="media.not_found">
          <Notice tone="error" title={t('admin.media.not_found')} />
        </div>
      </>
    );
  }
  if (query.isError) {
    return (
      <>
        {header(t('admin.media.media'))}
        <LoadFailed
          title={t('admin.media.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      </>
    );
  }
  if (query.isPending) {
    return (
      <>
        {header(t('admin.media.media'))}
        <Loading />
      </>
    );
  }
  const media = query.data;
  const kind = mediaKindLabel(media.media_kind);
  const state = claimState(media.cases, me?.admin.id);
  const open_cases = media.cases.filter((c) => c.status === 'queued' || c.status === 'claimed');
  const decidable = open_cases.length > 0 && state !== 'other' && media.status !== 'deleted';
  const block = approveBlock(media, face);
  const labels = labelTexts(media.moderation_labels);

  const close = () => {
    setOpen(null);
    setFace(undefined);
    setRefusal(null);
  };
  const after = (outcome: ModerationOutcome) => {
    if (outcome.kind === 'done') close();
    else setRefusal(refusalKey(outcome));
  };
  const decide = async (decision: MediaDecision, reason: string, code?: string) => {
    if (decision === 'approve' && needsFaceDecision(media) && !face) {
      setRefusal('admin.media.face_required');
      return;
    }
    if (decision === 'approve' && block) {
      setRefusal(BLOCK_KEYS[block]);
      return;
    }
    after(
      await actions.decide(
        media.media_id,
        decideBody(media, { decision, faceMatch: face, reasonCode: code, reason }),
      ),
    );
  };
  const claimOrRelease = async (which: 'claim' | 'release') => {
    const outcome =
      which === 'claim'
        ? await actions.claim(media.media_id)
        : await actions.release(media.media_id);
    setRefusal(outcome.kind === 'refused' ? refusalKey(outcome) : null);
  };

  const decisionButton = (
    decision: MediaDecision,
    variant: 'primary' | 'secondary' | 'destructive',
  ) => (
    <Button
      variant={variant}
      disabled={!decidable}
      onClick={() => {
        setRefusal(null);
        setOpen(decision);
      }}
      data-testid={`media.${decision}`}
    >
      {t(`admin.media.${decision}` as MessageKey)}
    </Button>
  );

  return (
    <>
      <PageHeader
        title={kind}
        description={media.member.nickname ?? t('admin.media.no_nickname')}
        crumbs={crumbs(kind)}
        actions={
          state === 'unclaimed' ? (
            <Button
              variant="secondary"
              loading={actions.busy}
              onClick={() => void claimOrRelease('claim')}
              data-testid="media.claim"
            >
              {t('admin.media.claim')}
            </Button>
          ) : state === 'mine' ? (
            <Button
              variant="secondary"
              loading={actions.busy}
              onClick={() => void claimOrRelease('release')}
              data-testid="media.release"
            >
              {t('admin.media.release')}
            </Button>
          ) : undefined
        }
      />
      {refusal && open === null ? (
        <div className="mb-4" data-testid="media.refused">
          <Notice live tone="warning" title={t(refusal)} />
        </div>
      ) : null}
      {state === 'other' ? (
        <div className="mb-4" data-testid="media.claimed_by_other">
          <Notice tone="info" title={t('admin.media.claimed_by_other')} />
        </div>
      ) : null}
      {open_cases.length === 0 ? (
        <div className="mb-4" data-testid="media.no_open_case">
          <Notice tone="info" title={t('admin.media.no_open_case')} />
        </div>
      ) : null}
      <div className="grid gap-6 lg:grid-cols-[minmax(0,28rem)_1fr]">
        <Preview media={media} onExpired={() => void query.refetch()} />
        <div className="flex flex-col gap-4">
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-body-sm">
            <dt className="text-fg-2">{t('admin.media.status')}</dt>
            <dd data-testid="media.status">
              <StatusBadge tone="neutral">
                {t(`admin.media.status_${media.status}` as MessageKey)}
              </StatusBadge>{' '}
              {t(`admin.media.moderation_${media.moderation_status}` as MessageKey)}
            </dd>
            <dt className="text-fg-2">{t('admin.media.labels')}</dt>
            <dd data-testid="media.labels">
              {labels.length > 0 ? labels.join(', ') : t('admin.media.no_labels')}
            </dd>
            <dt className="text-fg-2">{t('admin.media.face_match')}</dt>
            <dd data-testid="media.face">
              {faceMatchLabel(media.face_match)}
              {percent(media.face_match_score) ? ` · ${percent(media.face_match_score)}` : ''}
            </dd>
            <dt className="text-fg-2">{t('admin.media.ai_score')}</dt>
            <dd>{percent(media.ai_generated_score) ?? '—'}</dd>
            <dt className="text-fg-2">{t('admin.media.colour_filter')}</dt>
            <dd data-testid="media.colour">
              {t(media.colour_filter_detected ? 'admin.media.yes' : 'admin.media.no')}
            </dd>
            <dt className="text-fg-2">{t('admin.media.member')}</dt>
            <dd>
              {media.member.user_id ? (
                <Link
                  to="/members/$memberId"
                  params={{ memberId: media.member.user_id }}
                  className="underline"
                >
                  {media.member.nickname ?? t('admin.media.no_nickname')}
                </Link>
              ) : (
                (media.member.nickname ?? t('admin.media.no_nickname'))
              )}
              {media.member.country ? ` · ${media.member.country}` : ''}
            </dd>
            <dt className="text-fg-2">{t('admin.media.uploaded')}</dt>
            <dd>{formatDayTime(media.uploaded_at)}</dd>
          </dl>
          <section aria-labelledby="media-decide" className="flex flex-col gap-2">
            <h2 id="media-decide" className="text-title-sm font-bold">
              {t('admin.media.decide')}
            </h2>
            {block && block !== 'face' ? (
              <div data-testid="media.approve_blocked">
                <Notice tone="info" title={t(BLOCK_KEYS[block])} />
              </div>
            ) : null}
            <div className="flex flex-wrap gap-2">
              {decisionButton('approve', 'primary')}
              {decisionButton('reject', 'destructive')}
              {decisionButton('hide', 'secondary')}
              {decisionButton('escalate', 'secondary')}
            </div>
          </section>
          <section aria-labelledby="media-cases" className="flex flex-col gap-2">
            <h2 id="media-cases" className="text-title-sm font-bold">
              {t('admin.media.cases')}
            </h2>
            <ul className="flex flex-col gap-1 text-body-sm" data-testid="media.cases">
              {media.cases.map((item) => (
                <li key={item.case_id}>
                  {t(`admin.media.case_${item.kind}` as MessageKey)} ·{' '}
                  {t(`admin.media.case_status_${item.status}` as MessageKey)}
                  {item.escalated_at ? ` · ${t('admin.media.escalated')}` : ''}
                </li>
              ))}
            </ul>
          </section>
          <section aria-labelledby="media-history" className="flex flex-col gap-2">
            <h2 id="media-history" className="text-title-sm font-bold">
              {t('admin.media.history')}
            </h2>
            {media.actions.length === 0 ? (
              <p className="text-body-sm text-fg-2">{t('admin.media.no_history')}</p>
            ) : (
              <ul className="flex flex-col gap-1 text-body-sm" data-testid="media.history">
                {media.actions.map((item) => (
                  <li key={item.id}>
                    {formatDayTime(item.created_at)} · {item.action} · {item.reason_code}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </div>
      <MediaDecisionDialog
        open={open === 'approve'}
        title={t('admin.media.approve_title')}
        confirmLabel={t('admin.media.approve')}
        busy={actions.busy}
        notice={refusal ? <Notice live tone="warning" title={t(refusal)} /> : undefined}
        onConfirm={(reason) => void decide('approve', reason)}
        onClose={close}
        testId="media.approve_dialog"
      >
        {needsFaceDecision(media) ? (
          <fieldset className="flex flex-col gap-2" data-testid="media.face_decision">
            <legend className="mb-1 text-body-sm font-bold">
              {t('admin.media.face_decision')}
            </legend>
            {(['match', 'no_match'] as const).map((value) => (
              <label key={value} className="inline-flex items-center gap-2 text-body-sm">
                <input
                  type="radio"
                  name="face_decision"
                  value={value}
                  checked={face === value}
                  onChange={() => setFace(value)}
                  data-testid={`media.face_${value}`}
                />
                {t(value === 'match' ? 'admin.media.face_match_yes' : 'admin.media.face_match_no')}
              </label>
            ))}
          </fieldset>
        ) : null}
      </MediaDecisionDialog>
      <MediaDecisionDialog
        open={open === 'reject'}
        title={t('admin.media.reject_title')}
        confirmLabel={t('admin.media.reject')}
        reasons={reasons.data ?? []}
        reasonsLoading={reasons.isPending}
        busy={actions.busy}
        notice={refusal ? <Notice live tone="warning" title={t(refusal)} /> : undefined}
        onConfirm={(reason, code) => void decide('reject', reason, code)}
        onClose={close}
        testId="media.reject_dialog"
      />
      <MediaDecisionDialog
        open={open === 'hide'}
        title={t('admin.media.hide_title')}
        confirmLabel={t('admin.media.hide')}
        busy={actions.busy}
        notice={
          refusal ? (
            <Notice live tone="warning" title={t(refusal)} />
          ) : (
            <Notice tone="info" title={t('admin.media.hide_main_note')} />
          )
        }
        onConfirm={(reason) => void decide('hide', reason)}
        onClose={close}
        testId="media.hide_dialog"
      />
      <MediaDecisionDialog
        open={open === 'escalate'}
        title={t('admin.media.escalate_title')}
        confirmLabel={t('admin.media.escalate')}
        busy={actions.busy}
        notice={
          refusal ? (
            <Notice live tone="warning" title={t(refusal)} />
          ) : (
            <Notice tone="info" title={t('admin.media.escalate_note')} />
          )
        }
        onConfirm={(reason) => void decide('escalate', reason)}
        onClose={close}
        testId="media.escalate_dialog"
      />
    </>
  );
}
