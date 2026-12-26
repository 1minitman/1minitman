import { Button, Notice, StatusBadge, VoiceNote } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { formatDayTime } from '../auth/format';
import { t, type MessageKey } from '../lib/i18n';
import { voiceNoteLabels } from '../lib/labels';
import { labelTexts, type PromptItem, type RejectReason } from '../lib/media-moderation';
import { anyFieldError, fieldErrorsOf, problemOf } from '../lib/problem';
import { MediaDecisionDialog } from './media-decision-dialog';
import type { useModerationActions } from './media-actions';
import { mediaDetailQuery } from './media-queries';

// One prompt answer in A13's Prompts tab (P-0891; rule 19): the words or the transcript, the
// labels, the member; Approve, or Remove with no Undo (the member is told). A voice answer plays
// from its media's 5-minute link; a reviewer whose scope cannot open the media reads the
// transcript instead (GAP-MOD04-54). Removal codes: no `prompt_remove` catalogue exists yet
// (GAP-MOD04-12), so the media reject catalogue stands in, and production refuses the removal.

function PromptVoice({ mediaId }: { mediaId: string }) {
  const query = useQuery(mediaDetailQuery(mediaId));
  if (query.isPending)
    return <p className="text-body-sm text-fg-2">{t('admin.media.loading_voice')}</p>;
  if (query.isError) {
    const missing = problemOf(query.error).reason === 'not_found';
    return (
      <div data-testid="prompt.voice_unavailable">
        <Notice
          tone="info"
          title={t(missing ? 'admin.media.voice_out_of_scope' : 'admin.media.voice_failed')}
        />
      </div>
    );
  }
  const preview = query.data.preview;
  if (!preview) {
    return <p className="text-body-sm text-fg-2">{t('admin.media.processing')}</p>;
  }
  return (
    <VoiceNote
      src={preview.url}
      durationSeconds={
        query.data.duration_ms === null ? undefined : Math.round(query.data.duration_ms / 1000)
      }
      labels={voiceNoteLabels(t('admin.media.voice_answer'))}
    />
  );
}

// P-1021 (C2): the decide body's fields the dialog shows, and each field's name.
type DialogField = 'reason' | 'code';
const DIALOG_FIELDS: Readonly<Record<string, DialogField>> = {
  reason: 'reason',
  reason_code: 'code',
};
const DIALOG_LABEL: Record<DialogField, MessageKey> = {
  reason: 'admin.media.reason',
  code: 'admin.media.reason_code',
};

export function PromptRow({
  item,
  reasons,
  reasonsLoading,
  actions,
}: {
  item: PromptItem;
  reasons: readonly RejectReason[];
  reasonsLoading: boolean;
  actions: ReturnType<typeof useModerationActions>;
}) {
  const [open, setOpen] = useState<'approve' | 'remove' | null>(null);
  const [listening, setListening] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  // P-1021 (C2): the dialog's fields the API refused (422), said under each; the dialog stays open.
  const [invalid, setInvalid] = useState<{ reason?: string; code?: string }>({});
  const labels = labelTexts(item.moderation_labels);
  const member = item.member.nickname ?? t('admin.media.no_nickname');
  const send = async (decision: 'approve' | 'remove', reason: string, code?: string) => {
    setInvalid({});
    const outcome = await actions.decidePrompt(item.answer_id, decision, reason, code);
    const fields =
      outcome.kind === 'refused' && outcome.why === 'validation'
        ? fieldErrorsOf(outcome.problem, DIALOG_FIELDS, (field) => t(DIALOG_LABEL[field]))
        : {};
    if (anyFieldError(fields)) {
      setInvalid(fields);
      return;
    }
    if (outcome.kind === 'done') {
      setOpen(null);
      setRefused(null);
    } else if (outcome.kind === 'refused') {
      // Final for this answer (production refuses removal, or it was already decided): the
      // dialog closes and the row says why.
      setOpen(null);
      setRefused(
        outcome.why === 'illegal_state'
          ? t('admin.media.prompt_refused')
          : t('admin.media.refused_other'),
      );
    }
  };
  return (
    <li
      className="flex flex-col gap-2 rounded-md border border-border bg-surface p-3"
      data-testid="prompt.row"
      data-answer-id={item.answer_id}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-bold">
          {t(item.kind === 'voice' ? 'admin.media.prompt_voice' : 'admin.media.prompt_text')}
          <span className="ms-2 font-mono text-caption text-fg-2">{item.prompt_key}</span>
        </span>
        <StatusBadge tone={item.moderation_status === 'flagged' ? 'warning' : 'neutral'}>
          {t(`admin.media.moderation_${item.moderation_status}`)}
        </StatusBadge>
      </div>
      {item.text ? (
        <blockquote
          className="whitespace-pre-wrap border-s-2 border-border ps-3"
          data-testid="prompt.text"
        >
          {item.text}
        </blockquote>
      ) : null}
      {item.kind === 'voice' ? (
        <div className="flex flex-col gap-2">
          <div>
            <span className="text-body-sm font-bold">{t('admin.media.transcript')}</span>
            <p className="whitespace-pre-wrap text-body-sm" data-testid="prompt.transcript">
              {item.transcript ?? t('admin.media.no_transcript')}
            </p>
          </div>
          {item.media_id ? (
            listening ? (
              <PromptVoice mediaId={item.media_id} />
            ) : (
              <div>
                <Button
                  variant="secondary"
                  size="compact"
                  onClick={() => setListening(true)}
                  data-testid="prompt.listen"
                >
                  {t('admin.media.listen')}
                </Button>
              </div>
            )
          ) : null}
        </div>
      ) : null}
      <p className="text-body-sm text-fg-2">
        <span data-testid="prompt.labels">
          {labels.length > 0 ? labels.join(', ') : t('admin.media.no_labels')}
        </span>
        {' · '}
        {member}
        {item.member.country ? ` · ${item.member.country}` : ''}
        {' · '}
        {formatDayTime(item.updated_at)}
      </p>
      {refused ? (
        <div data-testid="prompt.refused">
          <Notice live tone="warning" title={refused} />
        </div>
      ) : null}
      <div className="flex gap-2">
        <Button size="compact" onClick={() => setOpen('approve')} data-testid="prompt.approve">
          {t('admin.media.approve')}
        </Button>
        <Button
          size="compact"
          variant="destructive"
          onClick={() => setOpen('remove')}
          data-testid="prompt.remove"
        >
          {t('admin.media.remove')}
        </Button>
      </div>
      <MediaDecisionDialog
        open={open === 'approve'}
        title={t('admin.media.prompt_approve_title')}
        confirmLabel={t('admin.media.approve')}
        busy={actions.busy}
        onConfirm={(reason) => void send('approve', reason)}
        onClose={() => {
          setInvalid({});
          setOpen(null);
        }}
        refused={invalid}
        onEdit={() => setInvalid({})}
        testId="prompt.approve_dialog"
      />
      <MediaDecisionDialog
        open={open === 'remove'}
        title={t('admin.media.prompt_remove_title')}
        confirmLabel={t('admin.media.remove')}
        reasons={reasons}
        reasonsLoading={reasonsLoading}
        busy={actions.busy}
        notice={<Notice tone="warning" title={t('admin.media.prompt_remove_warning')} />}
        onConfirm={(reason, code) => void send('remove', reason, code)}
        onClose={() => {
          setInvalid({});
          setOpen(null);
        }}
        refused={invalid}
        onEdit={() => setInvalid({})}
        testId="prompt.remove_dialog"
      />
    </li>
  );
}
