import { Button } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { isUrgent, noticeLink, noticeText } from '../lib/console-shell';
import { t } from '../lib/i18n';
import { noticesQuery, useMarkRead } from './console-queries';

// The critical banner of board A-A04d: the newest unread notice of priority 1 ("priority 1 = high
// (banner)", [SQL] `admin_notifications`). "Open" marks it read and follows its link; "Dismiss"
// hides it in this tab and leaves it unread in the bell.

export const UrgentBanner = () => {
  const notices = useQuery(noticesQuery(false));
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
  const navigate = useNavigate();
  const mark = useMarkRead();
  const notice = notices.data?.items.find(
    (item) => isUrgent(item) && !item.read_at && !dismissed.has(item.id),
  );
  if (!notice) return null;
  const link = noticeLink(notice);
  return (
    <div
      role="alert"
      data-testid="shell.urgent"
      className="flex shrink-0 flex-wrap items-center gap-3 border-b px-6 py-2.5 text-body-sm font-bold"
    >
      <TriangleAlert aria-hidden focusable={false} className="size-4.5 shrink-0 text-error" />
      <span className="min-w-0 flex-1">{noticeText(notice).title}</span>
      {link ? (
        <Button
          variant="secondary"
          size="compact"
          data-testid="shell.urgent.open"
          onClick={() => {
            mark.mutate(notice.id);
            void navigate({ to: link as never });
          }}
        >
          {t('admin.notifications.open')}
        </Button>
      ) : null}
      <Button
        variant="ghost"
        size="compact"
        data-testid="shell.urgent.dismiss"
        onClick={() => setDismissed((ids) => new Set([...ids, notice.id]))}
      >
        {t('admin.common.dismiss')}
      </Button>
    </div>
  );
};
