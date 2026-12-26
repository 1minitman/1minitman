import { Button, SegmentedControl, Spinner, cn } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Bell } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { bellLabel, unreadBadge } from '../lib/console-shell';
import { t } from '../lib/i18n';
import { noticesQuery, useMarkRead } from './console-queries';
import { NoticeList } from './notice-list';
import { useOnline } from './use-online';

// The bell and its panel (admin spec A04, board A-A04d): the unread count, All or Unread, the
// newest notices, "Mark all read" and "See all". A dialog that is not modal: Esc or a click
// outside closes it, and Esc puts focus back on the bell, as the user menu does.

export const NotificationsBell = () => {
  const [open, setOpen] = useState(false);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const panelId = useId();
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const online = useOnline();
  // The count comes from the "All" page, which the shell reads anyway; the list follows the tab.
  const all = useQuery(noticesQuery(false));
  const list = useQuery({ ...noticesQuery(unreadOnly), enabled: open });
  const mark = useMarkRead();
  const unread = all.data?.unread_count ?? 0;
  const badge = unreadBadge(unread);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!panel.current?.contains(target) && !button.current?.contains(target)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  const notices = list.data?.items ?? [];
  return (
    <div className="relative">
      <button
        ref={button}
        type="button"
        aria-label={bellLabel(unread)}
        aria-expanded={open}
        aria-controls={panelId}
        data-testid="shell.bell"
        onClick={() => setOpen((value) => !value)}
        className={cn(
          'relative inline-flex h-10 min-w-10 shrink-0 items-center justify-center rounded-sm hover:bg-surface max-md:h-11 max-md:min-w-11',
          open && 'bg-sunken',
        )}
      >
        <Bell aria-hidden focusable={false} className="size-4.5" />
        {badge ? (
          <span
            aria-hidden
            data-testid="shell.bell.count"
            className="absolute top-0.5 right-0.5 inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-sm bg-fg px-1 text-caption font-extrabold text-bg ring-2 ring-bg"
          >
            {badge}
          </span>
        ) : null}
      </button>
      {open ? (
        <div
          ref={panel}
          id={panelId}
          role="dialog"
          aria-label={t('admin.notifications.title')}
          data-testid="shell.bell.panel"
          className="absolute top-full right-0 z-20 mt-1 w-110 max-w-[calc(100vw-1rem)] rounded-sm border border-border-strong bg-card shadow-menu"
        >
          <div className="flex items-center justify-between gap-3 px-4 pt-3.5 pb-2.5">
            <h2 className="text-title">{t('admin.notifications.title')}</h2>
            <SegmentedControl
              label={t('admin.notifications.show')}
              data-testid="shell.bell.show"
              value={unreadOnly ? 'unread' : 'all'}
              onChange={(value) => setUnreadOnly(value === 'unread')}
              options={[
                { value: 'all', label: t('admin.notifications.all') },
                { value: 'unread', label: t('admin.notifications.unread') },
              ]}
            />
          </div>
          <div className="max-h-[60vh] overflow-y-auto">
            {list.isPending ? (
              <div className="flex justify-center border-t p-4" role="status">
                <Spinner />
                <span className="sr-only">{t('admin.common.loading')}</span>
              </div>
            ) : list.isError ? (
              <p role="alert" className="border-t px-4 py-3 text-body-sm">
                {t('admin.notifications.error')}
              </p>
            ) : notices.length === 0 ? (
              <p
                className="border-t px-4 py-3 text-body-sm text-fg-2"
                data-testid="shell.bell.empty"
              >
                {unreadOnly
                  ? t('admin.notifications.empty_unread')
                  : t('admin.notifications.empty')}
              </p>
            ) : (
              <NoticeList
                notices={notices}
                testId="shell.bell.list"
                onOpened={() => setOpen(false)}
              />
            )}
          </div>
          <div className="flex items-center justify-between gap-3 border-t px-4 py-2.5">
            <Button
              variant="ghost"
              size="compact"
              data-testid="shell.bell.read-all"
              disabled={!online || unread === 0 || mark.isPending}
              onClick={() => mark.mutate('all')}
            >
              {t('admin.notifications.mark_all_read')}
            </Button>
            <Link
              to="/notifications"
              data-testid="shell.bell.see-all"
              onClick={() => setOpen(false)}
              className="inline-flex min-h-8 items-center text-body-sm font-extrabold underline-offset-2 hover:underline"
            >
              {t('admin.notifications.see_all')}
            </Link>
          </div>
        </div>
      ) : null}
    </div>
  );
};
