import type { ReactNode } from 'react';
import { formatDayTime } from '../auth/format';
import { t } from '../lib/i18n';
import { internalNotes, memberThread, type SupportMessage } from '../lib/support';

// A27's conversation (P-0741). The member thread is built only from `memberThread`, so an internal
// note can never render in it (rule 5); the notes have their own panel, marked as staff only.

const author = (message: SupportMessage) => {
  switch (message.author_kind) {
    case 'agent':
      return message.agent_display_name ?? t('admin.support.author_agent');
    case 'member':
      return t('admin.support.author_member');
    case 'visitor':
      return t('admin.support.author_visitor');
    default:
      return t('admin.support.author_system');
  }
};

const Entry = ({ message }: { message: SupportMessage }) => (
  <li className="rounded-md border border-line p-3" data-testid="support.message">
    <p className="text-caption text-fg-2">
      <span className="font-bold">{author(message)}</span> · {formatDayTime(message.created_at)}
      {message.author_kind === 'agent' && message.read_by_member_at
        ? ` · ${t('admin.support.read_by_member')}`
        : ''}
    </p>
    <p className="mt-1 whitespace-pre-wrap text-body-sm">{message.body}</p>
  </li>
);

/** What the member sees: never a note. */
export function MemberThread({ messages }: { messages: readonly SupportMessage[] }) {
  const thread = memberThread(messages);
  return (
    <section aria-labelledby="support-thread" data-testid="support.thread" className="mb-6">
      <h2 id="support-thread" className="mb-2 text-heading-sm font-bold">
        {t('admin.support.thread')}
      </h2>
      {thread.length === 0 ? (
        <p className="text-body-sm text-fg-2">{t('admin.support.thread_empty')}</p>
      ) : (
        <ol className="flex flex-col gap-2">
          {thread.map((message) => (
            <Entry key={message.id} message={message} />
          ))}
        </ol>
      )}
    </section>
  );
}

/** Staff only (rule 5). */
/** The staff-only notes, and (P-0756) the only place a note is written: `children` is its composer. */
export function InternalNotes({
  messages,
  children,
}: {
  messages: readonly SupportMessage[];
  children?: ReactNode;
}) {
  const notes = internalNotes(messages);
  return (
    <section aria-labelledby="support-notes" data-testid="support.notes" className="mb-6">
      <h2 id="support-notes" className="mb-1 text-heading-sm font-bold">
        {t('admin.support.notes')}
      </h2>
      <p className="mb-2 text-caption text-fg-2">{t('admin.support.notes_hint')}</p>
      {notes.length === 0 ? (
        <p className="text-body-sm text-fg-2">{t('admin.support.notes_empty')}</p>
      ) : (
        <ol className="flex flex-col gap-2">
          {notes.map((message) => (
            <Entry key={message.id} message={message} />
          ))}
        </ol>
      )}
      {children ? (
        <div className="mt-3" data-testid="support.note_composer">
          {children}
        </div>
      ) : null}
    </section>
  );
}
