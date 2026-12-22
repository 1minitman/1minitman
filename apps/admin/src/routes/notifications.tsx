import { Button, EmptyState, ErrorState, SegmentedControl, Spinner } from '@1minitman/ui-web';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { t } from '../lib/i18n';
import { problemMessage, problemOf } from '../lib/problem';
import { noticePagesQuery, noticesQuery, useMarkRead } from '../shell/console-queries';
import { NoticeList } from '../shell/notice-list';
import { PageHeader } from '../shell/page-header';
import { useOnline } from '../shell/use-online';
import { useValidSearch } from '../lib/route-search';

// `/notifications` (admin spec A04): every notice sent to the admin, newest first, All or
// Unread, a page at a time. No board draws the page, so it takes the panel's own rows and
// controls from A-A04d (GAP-MOD00-90). Shell-owned: any signed-in admin may open it.

export const Route = createFileRoute('/notifications')({
  validateSearch: (search: Record<string, unknown>): { unread?: true } =>
    search.unread === true || search.unread === 'true' ? { unread: true } : {},
  component: Notifications,
});

function Notifications() {
  const unreadOnly = useValidSearch(Route).unread === true;
  const navigate = useNavigate({ from: Route.fullPath });
  const online = useOnline();
  const pages = useInfiniteQuery(noticePagesQuery(unreadOnly));
  const count = useQuery(noticesQuery(false));
  const mark = useMarkRead();
  const notices = pages.data?.pages.flatMap((page) => page.items) ?? [];
  const unread = count.data?.unread_count ?? 0;

  return (
    <>
      <PageHeader
        title={t('admin.notifications.title')}
        description={t('admin.notifications.page_description')}
        crumbs={[]}
        actions={
          <Button
            variant="secondary"
            size="compact"
            data-testid="notifications.read-all"
            disabled={!online || unread === 0 || mark.isPending}
            onClick={() => mark.mutate('all')}
          >
            {t('admin.notifications.mark_all_read')}
          </Button>
        }
      />
      <div className="max-w-3xl">
        <SegmentedControl
          label={t('admin.notifications.show')}
          data-testid="notifications.show"
          value={unreadOnly ? 'unread' : 'all'}
          onChange={(value) =>
            void navigate({ search: value === 'unread' ? { unread: true } : {} })
          }
          options={[
            { value: 'all', label: t('admin.notifications.all') },
            { value: 'unread', label: t('admin.notifications.unread') },
          ]}
        />
        <div className="mt-4 rounded-sm border">
          {pages.isPending ? (
            <div className="flex justify-center p-6" role="status">
              <Spinner />
              <span className="sr-only">{t('admin.common.loading')}</span>
            </div>
          ) : pages.isError ? (
            <ErrorState
              title={t('admin.notifications.error')}
              message={problemMessage(problemOf(pages.error))}
              labels={{
                requestId: t('admin.common.request_id'),
                copyRequestId: t('admin.common.copy_request_id'),
                copied: t('admin.common.copied'),
                retry: t('admin.common.retry'),
              }}
              onRetry={() => void pages.refetch()}
            />
          ) : notices.length === 0 ? (
            <EmptyState
              title={
                unreadOnly ? t('admin.notifications.empty_unread') : t('admin.notifications.empty')
              }
            />
          ) : (
            <NoticeList notices={notices} testId="notifications.list" />
          )}
        </div>
        {pages.hasNextPage ? (
          <Button
            variant="secondary"
            size="compact"
            className="mt-4"
            data-testid="notifications.more"
            disabled={pages.isFetchingNextPage}
            onClick={() => void pages.fetchNextPage()}
          >
            {t('admin.notifications.more')}
          </Button>
        ) : null}
      </div>
    </>
  );
}
