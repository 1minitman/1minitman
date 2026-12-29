import {
  Button,
  ConfirmDialog,
  Field,
  Notice,
  Select,
  StatusBadge,
  TextArea,
  TextInput,
  useToast,
} from '@1minitman/ui-web';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import { useAdminNames, useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import { t, type MessageKey } from '../lib/i18n';
import { useActionKey } from '../lib/idempotency';
import {
  anyFieldError,
  call,
  fieldErrorsOf,
  problemMessage,
  problemOf,
  type ApiProblem,
} from '../lib/problem';
import { adminName } from '../lib/rbac';
import {
  isClosed,
  mentionsSecret,
  mergeTargetOf,
  replyClock,
  ticketPatch,
  TICKET_PRIORITIES,
  TICKET_STATUSES,
  type SupportTicketDetail,
  type TicketDraft,
} from '../lib/support';
import { PageHeader } from '../shell/page-header';
import { useSupportLive } from '../support/support-live';
import { ticketQuery } from '../support/support-queries';
import { channelLabel, statusLabel, supportCrumbs } from '../support/support-ui';
import { InternalNotes, MemberThread } from '../support/ticket-thread';
import { ReplyMacroPicker } from '../support/reply-macro-picker';
import { insertAt, placeholdersIn } from '../lib/reply-macros';

// Admin spec A27 `/support/inbox/:id` (MOD-14-ADM, P-0741; MOD-14 plan §4.3 rules 5, 8–11): the
// ticket, the member thread and the staff-only notes apart (rule 5), a reply or a note, status,
// priority and assignee (`If-Match`), merge into another ticket of the same member (rule 9), and
// escalation to trust and safety (rule 10). A reply and a note have separate composers (P-0756):
// the reply box under the thread, the note box inside the staff-only notes panel, each with its
// own draft and only its own button. The reply box warns, never blocks, when the text names a
// password or a code (rule 11). Every write carries an `Idempotency-Key` and takes step-up when
// the API asks for it. The page reads again every 10 seconds while shown (GAP-MOD14-61).

export const Route = createFileRoute('/support/inbox/$ticketId')({
  component: TicketPage,
});

function TicketPage() {
  const { ticketId } = Route.useParams();
  const live = useSupportLive();
  const query = useQuery(ticketQuery(ticketId, live));
  const crumbs = supportCrumbs({ label: t('admin.support.inbox_title'), to: '/support/inbox' });
  if (query.isPending) {
    return (
      <>
        <PageHeader title={t('admin.support.ticket_title')} crumbs={crumbs} />
        <Loading />
      </>
    );
  }
  if (query.isError) {
    // Out of scope answers 404 like a missing ticket (rule 10).
    const missing = problemOf(query.error).status === 404;
    return (
      <>
        <PageHeader title={t('admin.support.ticket_title')} crumbs={crumbs} />
        {missing ? (
          <div data-testid="support.not_found">
            <Notice tone="info" title={t('admin.support.not_found')} />
          </div>
        ) : (
          <LoadFailed
            title={t('admin.support.load_one_failed')}
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        )}
      </>
    );
  }
  return (
    <Ticket
      ticket={query.data.ticket}
      etag={query.data.etag}
      at={query.dataUpdatedAt}
      crumbs={crumbs}
    />
  );
}

type Dialog = { kind: 'escalate' } | { kind: 'merge'; targetId: string } | undefined;

// P-1021 (X8): the PATCH body's fields are the controls' own, each with its name.
type TicketField = keyof TicketDraft;
const TICKET_LABEL: Record<TicketField, MessageKey> = {
  status: 'admin.support.column_status',
  priority: 'admin.support.column_priority',
  assigned_admin_id: 'admin.support.column_assignee',
};
const TICKET_FIELDS: Readonly<Record<string, TicketField>> = {
  status: 'status',
  priority: 'priority',
  assigned_admin_id: 'assigned_admin_id',
};

function Ticket({
  ticket,
  etag,
  at,
  crumbs,
}: {
  ticket: SupportTicketDetail;
  etag: string;
  at: number;
  crumbs: ReturnType<typeof supportCrumbs>;
}) {
  const { me, holds } = useHolds();
  const { names, admins, allowed: canListAdmins } = useAdminNames();
  const queryClient = useQueryClient();
  const toast = useToast();
  const stepUp = useStepUp();
  const replyKey = useActionKey();
  const noteKey = useActionKey();
  const mergeKey = useActionKey();
  const escalateKey = useActionKey();
  const saveKey = useActionKey();
  // Two composers, two drafts (P-0756): the reply box can only reply and the box in the notes panel
  // can only add a note, so a staff note can never go to the member by a mis-click.
  const [replyText, setReplyText] = useState('');
  const [noteText, setNoteText] = useState('');
  const replyBox = useRef<HTMLTextAreaElement>(null);
  // P-0761: a member never receives a raw `{word}`; Send waits until each one is replaced.
  const leftOver = placeholdersIn(replyText);
  const insertMacro = (text: string) => {
    const box = replyBox.current;
    const { text: next, caret } = insertAt(
      replyText,
      text,
      box?.selectionStart ?? replyText.length,
      box?.selectionEnd ?? replyText.length,
    );
    setReplyText(next.slice(0, 4000));
    requestAnimationFrame(() => {
      box?.focus();
      box?.setSelectionRange(caret, caret);
    });
  };
  const [busy, setBusy] = useState<string | undefined>();
  const [draft, setDraftState] = useState<TicketDraft>({
    status: ticket.status,
    priority: ticket.priority,
    assigned_admin_id: ticket.assigned_admin_id,
  });
  // P-1021 (X8): the controls the API refused (422 `validation`, such as an assignee it does not
  // allow), under each until it changes.
  const [refused, setRefused] = useState<Partial<Record<TicketField, string>>>({});
  const setDraft = (next: TicketDraft) => {
    setRefused({});
    setDraftState(next);
  };
  const [mergeText, setMergeText] = useState('');
  const [dialog, setDialog] = useState<Dialog>();
  const [caseRef, setCaseRef] = useState<string | undefined>();
  const closed = isClosed(ticket);
  const clock = replyClock(ticket, at);
  const patch = ticketPatch(ticket, draft);
  const mergeTarget = mergeTargetOf(mergeText, ticket.id);
  const safety = ticket.channel === 'safety';

  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ['support', 'ticket', ticket.id] }),
      queryClient.invalidateQueries({ queryKey: ['support', 'queue'] }),
    ]);

  const run = async (
    name: string,
    label: string,
    work: () => Promise<unknown>,
    /** Says a refusal on the screen itself; true when it did, so no toast is shown. */
    placed?: (problem: ApiProblem) => boolean,
  ) => {
    setBusy(name);
    try {
      await stepUp.run(work, label);
      await refresh();
      return true;
    } catch (error) {
      if (!isStepUpCancelled(error)) {
        const problem = problemOf(error);
        if (placed?.(problem)) return false;
        toast.show({
          tone: 'error',
          message:
            problem.reason === 'ticket_closed'
              ? t('admin.support.refused_closed')
              : problem.reason === 'precondition_failed'
                ? t('admin.support.refused_changed')
                : problemMessage(problem),
        });
        if (problem.reason === 'precondition_failed') await refresh();
      }
      return false;
    } finally {
      setBusy(undefined);
    }
  };

  const send = async (as: 'reply' | 'note') => {
    const body = { body: (as === 'reply' ? replyText : noteText).trim() };
    const key = as === 'reply' ? replyKey : noteKey;
    const path =
      as === 'reply'
        ? '/admin/v1/support/tickets/{id}/messages'
        : '/admin/v1/support/tickets/{id}/notes';
    const ok = await run(as, t(`admin.support.${as === 'reply' ? 'send_reply' : 'add_note'}`), () =>
      key.run(body, (header) =>
        call(api.POST(path, { params: { path: { id: ticket.id }, header }, body } as never)),
      ),
    );
    if (ok) {
      if (as === 'reply') setReplyText('');
      else setNoteText('');
      toast.show({
        tone: 'success',
        message: t(as === 'reply' ? 'admin.support.reply_sent' : 'admin.support.note_added'),
      });
    }
  };

  const save = async () => {
    if (!patch) return;
    setRefused({});
    // The key goes with this change of this version (P-0994): a retry is answered once.
    const ok = await run(
      'save',
      t('admin.support.save'),
      () =>
        saveKey.run({ etag, patch }, (header) =>
          call(
            api.PATCH('/admin/v1/support/tickets/{id}', {
              params: { path: { id: ticket.id }, header: { ...header, 'if-match': etag } },
              body: patch,
            } as never),
          ),
        ),
      (problem) => {
        const fields = fieldErrorsOf(problem, TICKET_FIELDS, (field) => t(TICKET_LABEL[field]));
        if (!anyFieldError(fields)) return false;
        setRefused(fields);
        return true;
      },
    );
    if (ok) toast.show({ tone: 'success', message: t('admin.support.saved') });
  };

  const merge = async (targetId: string) => {
    const body = { target_id: targetId };
    const ok = await run('merge', t('admin.support.merge'), () =>
      mergeKey.run(body, (header) =>
        call(
          api.POST('/admin/v1/support/tickets/{id}/merge', {
            params: { path: { id: ticket.id }, header },
            body,
          } as never),
        ),
      ),
    );
    setDialog(undefined);
    if (ok) {
      setMergeText('');
      toast.show({ tone: 'success', message: t('admin.support.merged') });
    }
  };

  const escalate = async () => {
    let ref: string | undefined;
    const ok = await run('escalate', t('admin.support.escalate'), async () => {
      const answer = (await escalateKey.run({}, (header) =>
        call(
          api.POST('/admin/v1/support/tickets/{id}/escalate', {
            params: { path: { id: ticket.id }, header },
          } as never),
        ),
      )) as { case_ref: string };
      ref = answer.case_ref;
    });
    setDialog(undefined);
    if (ok && ref) setCaseRef(ref);
  };

  return (
    <>
      <PageHeader
        title={ticket.subject ?? t('admin.support.no_subject')}
        description={`${ticket.public_ref} · ${channelLabel(ticket.channel)}`}
        crumbs={[...crumbs, { label: ticket.public_ref }]}
      />
      <div className="mb-4 flex flex-wrap items-center gap-2" data-testid="support.header">
        <StatusBadge>{statusLabel(ticket.status)}</StatusBadge>
        <StatusBadge>
          {t('admin.support.priority_value', { priority: ticket.priority })}
        </StatusBadge>
        {clock === 'overdue' ? (
          <StatusBadge tone="error">{t('admin.support.overdue')}</StatusBadge>
        ) : null}
        <span className="text-body-sm text-fg-2">
          {ticket.member_id && !safety && holds('users.read') ? (
            <Link
              to="/members/$memberId"
              params={{ memberId: ticket.member_id }}
              className="underline"
              data-testid="support.member"
            >
              {t('admin.support.member_link', { id: ticket.member_id.slice(-8) })}
            </Link>
          ) : ticket.member_id ? (
            t('admin.support.member_id', { id: ticket.member_id.slice(-8) })
          ) : (
            (ticket.contact_email_masked ?? '—')
          )}
          {' · '}
          {t('admin.support.created', { day: formatDayTime(ticket.created_at) })}
        </span>
      </div>
      {safety ? (
        <div className="mb-4" data-testid="support.safety">
          <Notice tone="info" title={t('admin.support.safety_note')} />
        </div>
      ) : null}
      {ticket.merged_into_id ? (
        <div className="mb-4" data-testid="support.merged">
          <Notice tone="info" title={t('admin.support.merged_into')}>
            <Link
              to="/support/inbox/$ticketId"
              params={{ ticketId: ticket.merged_into_id }}
              className="underline"
            >
              {t('admin.support.open_target')}
            </Link>
          </Notice>
        </div>
      ) : null}
      {caseRef ? (
        <div className="mb-4" data-testid="support.case_ref">
          <Notice live tone="success" title={t('admin.support.escalated', { ref: caseRef })} />
        </div>
      ) : null}

      <div className="grid gap-6 lg:grid-cols-[2fr_1fr]">
        <div>
          <MemberThread messages={ticket.messages} />
          <section
            aria-labelledby="support-compose"
            className="mb-6"
            data-testid="support.composer"
          >
            <h2 id="support-compose" className="mb-2 text-heading-sm font-bold">
              {t('admin.support.compose')}
            </h2>
            <ReplyMacroPicker
              member={{
                member_nickname: ticket.member_nickname,
                member_locale: ticket.member_locale,
              }}
              disabled={closed || busy !== undefined}
              onInsert={insertMacro}
            />
            <Field label={t('admin.support.message')} hint={t('admin.support.reply_hint')}>
              {(control) => (
                <TextArea
                  {...control}
                  ref={replyBox}
                  value={replyText}
                  maxLength={4000}
                  rows={5}
                  onChange={(event) => setReplyText(event.target.value)}
                  data-testid="support.reply_text"
                />
              )}
            </Field>
            {mentionsSecret(replyText) ? (
              <p
                className="mt-1 text-body-sm text-warning"
                role="status"
                data-testid="support.secret_warning"
              >
                {t('admin.support.secret_warning')}
              </p>
            ) : null}
            {leftOver.length > 0 ? (
              <p
                className="mt-1 text-body-sm text-warning"
                role="status"
                data-testid="support.placeholder_left"
              >
                {t('admin.support.placeholder_left', { placeholders: leftOver.join(', ') })}
              </p>
            ) : null}
            <div className="mt-2">
              <Button
                disabled={
                  closed || replyText.trim() === '' || leftOver.length > 0 || busy !== undefined
                }
                loading={busy === 'reply'}
                onClick={() => void send('reply')}
                data-testid="support.send_reply"
              >
                {t('admin.support.send_reply')}
              </Button>
            </div>
            {closed ? (
              <p className="mt-1 text-body-sm text-fg-2">{t('admin.support.closed_hint')}</p>
            ) : null}
          </section>
          <InternalNotes messages={ticket.messages}>
            <Field label={t('admin.support.note_label')}>
              {(control) => (
                <TextArea
                  {...control}
                  value={noteText}
                  maxLength={4000}
                  rows={3}
                  onChange={(event) => setNoteText(event.target.value)}
                  data-testid="support.note_text"
                />
              )}
            </Field>
            <div className="mt-2">
              <Button
                variant="secondary"
                disabled={noteText.trim() === '' || busy !== undefined}
                loading={busy === 'note'}
                onClick={() => void send('note')}
                data-testid="support.add_note"
              >
                {t('admin.support.add_note')}
              </Button>
            </div>
          </InternalNotes>
        </div>

        <aside className="flex flex-col gap-4" data-testid="support.controls">
          <Field label={t('admin.support.column_status')} error={refused.status}>
            {(control) => (
              <Select
                {...control}
                value={draft.status}
                disabled={closed}
                onChange={(event) =>
                  setDraft({ ...draft, status: event.target.value as TicketDraft['status'] })
                }
                data-testid="support.set_status"
              >
                {TICKET_STATUSES.map((value) => (
                  <option key={value} value={value}>
                    {statusLabel(value)}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Field label={t('admin.support.column_priority')} error={refused.priority}>
            {(control) => (
              <Select
                {...control}
                value={String(draft.priority)}
                disabled={closed}
                onChange={(event) => setDraft({ ...draft, priority: Number(event.target.value) })}
                data-testid="support.set_priority"
              >
                {TICKET_PRIORITIES.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Field label={t('admin.support.column_assignee')} error={refused.assigned_admin_id}>
            {(control) => (
              <Select
                {...control}
                value={draft.assigned_admin_id ?? ''}
                disabled={closed}
                onChange={(event) =>
                  setDraft({ ...draft, assigned_admin_id: event.target.value || null })
                }
                data-testid="support.set_assignee"
              >
                <option value="">{t('admin.support.unassigned')}</option>
                {me ? <option value={me.admin.id}>{t('admin.support.assigned_me')}</option> : null}
                {ticket.assigned_admin_id &&
                ticket.assigned_admin_id !== me?.admin.id &&
                !admins.some((admin) => admin.id === ticket.assigned_admin_id) ? (
                  <option value={ticket.assigned_admin_id}>
                    {adminName(ticket.assigned_admin_id, names)}
                  </option>
                ) : null}
                {canListAdmins
                  ? admins
                      .filter((admin) => admin.id !== me?.admin.id)
                      .map((admin) => (
                        <option key={admin.id} value={admin.id}>
                          {admin.display_name}
                        </option>
                      ))
                  : null}
              </Select>
            )}
          </Field>
          <Button
            disabled={patch === null || busy !== undefined}
            loading={busy === 'save'}
            onClick={() => void save()}
            data-testid="support.save"
          >
            {t('admin.support.save')}
          </Button>

          <Field label={t('admin.support.merge_target')} hint={t('admin.support.merge_hint')}>
            {(control) => (
              <TextInput
                {...control}
                value={mergeText}
                disabled={closed}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => setMergeText(event.target.value)}
                data-testid="support.merge_target"
              />
            )}
          </Field>
          <Button
            variant="secondary"
            disabled={closed || mergeTarget === null || busy !== undefined}
            onClick={() => mergeTarget && setDialog({ kind: 'merge', targetId: mergeTarget })}
            data-testid="support.merge"
          >
            {t('admin.support.merge')}
          </Button>
          <Button
            variant="secondary"
            disabled={busy !== undefined}
            onClick={() => setDialog({ kind: 'escalate' })}
            data-testid="support.escalate"
          >
            {t('admin.support.escalate')}
          </Button>
        </aside>
      </div>

      <ConfirmDialog
        open={dialog !== undefined}
        onOpenChange={(next) => {
          if (!next && busy === undefined) setDialog(undefined);
        }}
        title={t(dialog?.kind === 'merge' ? 'admin.support.merge' : 'admin.support.escalate')}
        description={
          dialog?.kind === 'merge'
            ? t('admin.support.merge_body', { target: dialog.targetId })
            : t('admin.support.escalate_body')
        }
        destructive={dialog?.kind === 'merge'}
        labels={{
          confirm: t(dialog?.kind === 'merge' ? 'admin.support.merge' : 'admin.support.escalate'),
          cancel: t('admin.common.cancel'),
        }}
        busy={busy === 'merge' || busy === 'escalate'}
        onConfirm={() => {
          if (dialog?.kind === 'merge') void merge(dialog.targetId);
          else void escalate();
        }}
      />
    </>
  );
}
