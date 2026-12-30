import type { AdminNotification } from '@1minitman/contracts';
import { StatusBadge, cn } from '@1minitman/ui-web';
import { useNavigate } from '@tanstack/react-router';
import { isUrgent, noticeLink, noticeText, relativeTime } from '../lib/console-shell';
import { t } from '../lib/i18n';
import { useMarkRead } from './console-queries';

// One notice as board A-A04d draws it: the unread dot, the title, the body, the time and, for
// priority 1, "Urgent". The bell's panel and `/notifications` share it (GAP-MOD00-90). Opening a
// notice marks it read and follows its link; a notice with no link is marked read in place.

const row =
  'flex w-full items-start gap-3 border-t px-4 py-3 text-left hover:bg-sunken focus-visible:outline-2 focus-visible:-outline-offset-2';

export const NoticeList = ({
  notices,
  onOpened,
  testId,
}: {
  notices: readonly AdminNotification[];
  onOpened?: () => void;
  testId: string;
}) => {
  const navigate = useNavigate();
  const mark = useMarkRead();
  const open = (notice: AdminNotification) => {
    if (!notice.read_at) mark.mutate(notice.id);
    onOpened?.();
    const link = noticeLink(notice);
    if (link) void navigate({ to: link as never });
  };
  return (
    <ul data-testid={testId}>
      {notices.map((notice) => {
        const unread = !notice.read_at;
        const text = noticeText(notice);
        return (
          <li key={notice.id}>
            <button
              type="button"
              data-testid="notice"
              data-unread={unread || undefined}
              onClick={() => open(notice)}
              className={row}
            >
              <span
                aria-hidden
                className={cn(
                  'mt-2 size-2 shrink-0 rounded-full',
                  unread ? 'bg-fg' : 'bg-transparent',
                )}
              />
              <span className="min-w-0 flex-1">
                {unread ? (
                  <span className="sr-only">{t('admin.notifications.unread')}: </span>
                ) : null}
                <b className="block text-body-sm">{text.title}</b>
                {text.body ? (
                  <span className="block text-body-sm text-fg-2">{text.body}</span>
                ) : null}
                <span className="block text-body-sm text-fg-2">
                  <time dateTime={notice.created_at}>{relativeTime(notice.created_at)}</time>
                </span>
              </span>
              {isUrgent(notice) ? (
                <StatusBadge tone="error">{t('admin.notifications.urgent')}</StatusBadge>
              ) : null}
            </button>
          </li>
        );
      })}
    </ul>
  );
};
