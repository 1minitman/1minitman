import {
  Button,
  DataTable,
  EmptyState,
  Notice,
  SegmentedControl,
  StatusBadge,
  TierBadge,
  type DataTableColumn,
} from '@1minitman/ui-web';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { GroupActionDialog } from '../engagement/group-action-dialog';
import { ACTION_LABEL, useGroupActions } from '../engagement/group-actions';
import {
  groupAdminsQuery,
  groupDetailQuery,
  groupMembersQuery,
} from '../engagement/group-detail-queries';
import { useGroupMemberActions } from '../engagement/group-member-actions';
import { RemoveMemberDialog, TransferDialog } from '../engagement/group-member-dialogs';
import {
  MEMBER_ROLE_FILTERS,
  memberLabel,
  removable,
  statusCounts,
  transferShown,
  transferTargets,
  type AdminGroupMember,
  type MemberRoleFilter,
} from '../lib/group-detail';
import { useCursorStack } from '../lib/cursor-stack';
import { actionsFor, ownerTier, renameShown, type GroupAction } from '../lib/groups';
import { t, type MessageKey } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { problemOf } from '../lib/problem';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A18 `/engagement/groups/:id` (MOD-12-ADM-02, P-0896; TRX-671; coordinator rulings of
// 24 Dec 2026): the group's info, its rules, its counts (members by role and status, flagged
// messages, reports, events: counts only, never a message, AD-11) and its members with their
// tier (`GET /admin/v1/groups/{id}/members`). The list's actions through the same reason dialog;
// Transfer to one of the group's active admins (disabled, with why, when there is none), and
// Remove a member other than the owner. Needs groups.moderate.

export const Route = createFileRoute('/engagement/groups/$groupId')({ component: GroupDetail });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE_SIZE = 50;

const STATUS_TONE: Record<string, 'warning' | 'success' | 'neutral' | 'error'> = {
  pending_review: 'warning',
  active: 'success',
  paused: 'neutral',
  removed: 'error',
  deleted: 'neutral',
};

const Info = ({ label, children, id }: { label: string; children: ReactNode; id: string }) => (
  <div className="contents">
    <dt className="text-body-sm text-fg-2">{label}</dt>
    <dd className="text-body-sm" data-testid={`group.${id}`}>
      {children}
    </dd>
  </div>
);

function GroupDetail() {
  const { groupId } = Route.useParams();
  const valid = UUID.test(groupId);
  const query = useQuery({ ...groupDetailQuery(groupId), enabled: valid });
  const admins = useQuery({ ...groupAdminsQuery(groupId), enabled: valid && query.isSuccess });
  const [role, setRole] = useState<MemberRoleFilter>('all');
  const [cursors, setCursors] = useCursorStack({ groupId, role });
  const members = useQuery({
    ...groupMembersQuery(groupId, role, cursors.at(-1)),
    enabled: valid && query.isSuccess,
    placeholderData: keepPreviousData,
  });
  const [pending, setPending] = useState<GroupAction | null>(null);
  const [transferring, setTransferring] = useState(false);
  const [removing, setRemoving] = useState<AdminGroupMember | null>(null);
  const groupActions = useGroupActions();
  const memberActions = useGroupMemberActions();
  // Engagement › Groups › this group.
  const crumbs = (label: string) => [
    ...breadcrumbsFor('/engagement/groups').map((crumb) =>
      crumb.to ? crumb : { ...crumb, to: '/engagement/groups' },
    ),
    { label },
  ];

  if (!valid || (query.isError && problemOf(query.error).reason === 'not_found')) {
    return (
      <>
        <PageHeader title={t('admin.groups.group')} crumbs={crumbs(t('admin.groups.group'))} />
        <div data-testid="group.not_found">
          <Notice tone="error" title={t('admin.groups.not_found')} />
        </div>
      </>
    );
  }
  if (query.isError) {
    return (
      <>
        <PageHeader title={t('admin.groups.group')} crumbs={crumbs(t('admin.groups.group'))} />
        <LoadFailed
          title={t('admin.groups.detail_load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      </>
    );
  }
  const group = query.data;
  if (!group) return <Loading />;

  const targets = transferTargets(admins.data ?? []);
  const noTarget = admins.isSuccess && targets.length === 0;
  const page = members.data;
  const rows = page?.items ?? [];
  const counts = group.member_counts;

  const columns: DataTableColumn<AdminGroupMember>[] = [
    {
      id: 'member',
      header: t('admin.groups.column_member'),
      priority: true,
      cell: (member) => (
        <span className="font-bold" data-testid="group.member_name">
          {member.nickname ?? t('admin.groups.deleted_member', { id: member.user_id.slice(-8) })}
        </span>
      ),
    },
    {
      id: 'role',
      header: t('admin.groups.column_role'),
      cell: (member) => (
        <span data-testid="group.member_role">
          {t(`admin.groups.role_${member.role}` as MessageKey)}
        </span>
      ),
    },
    {
      id: 'status',
      header: t('admin.groups.column_status'),
      cell: (member) => (
        <span data-testid="group.member_status">
          {t(`admin.groups.member_${member.status}` as MessageKey)}
        </span>
      ),
    },
    {
      id: 'tier',
      header: t('admin.groups.column_tier'),
      cell: (member) => (
        <span data-testid="group.member_tier">
          <TierBadge tier={ownerTier(member.tier)}>
            {t(`admin.members.role_${member.tier}` as MessageKey)}
          </TierBadge>
        </span>
      ),
    },
    {
      id: 'joined',
      header: t('admin.groups.column_joined'),
      cell: (member) => (member.joined_at ? formatDayTime(member.joined_at) : '—'),
    },
  ];

  return (
    <>
      <PageHeader
        title={group.name}
        description={group.description ?? undefined}
        crumbs={crumbs(group.name)}
      />
      <div className="mb-4 flex flex-wrap items-center gap-2" data-testid="group.actions">
        <span data-testid="group.status">
          <StatusBadge tone={STATUS_TONE[group.status] ?? 'neutral'}>
            {t(`admin.groups.status_${group.status}` as MessageKey)}
          </StatusBadge>
        </span>
        {actionsFor(group, group.report_count > 0).map((action) => (
          <Button
            key={action}
            variant={action === 'remove' ? 'destructive-outline' : 'secondary'}
            size="compact"
            onClick={() => setPending(action)}
            data-testid={`groups.action.${action}`}
          >
            {t(ACTION_LABEL[action])}
          </Button>
        ))}
        {transferShown(group) ? (
          <Button
            variant="secondary"
            size="compact"
            disabled={!admins.isSuccess || noTarget}
            {...(noTarget ? { 'aria-describedby': 'group-transfer-none' } : {})}
            onClick={() => setTransferring(true)}
            data-testid="groups.action.transfer"
          >
            {t('admin.groups.transfer_open')}
          </Button>
        ) : null}
        {renameShown(group) ? (
          <Button
            variant="ghost"
            size="compact"
            disabled
            title={t('admin.groups.rename_unavailable')}
            data-testid="groups.action.rename"
          >
            {t('admin.groups.rename')}
          </Button>
        ) : null}
      </div>
      {transferShown(group) && noTarget ? (
        <p
          id="group-transfer-none"
          className="mb-4 text-caption text-fg-2"
          data-testid="group.transfer_none"
        >
          {t('admin.groups.transfer_none')}
        </p>
      ) : null}

      <section aria-labelledby="group-info" className="mb-6">
        <h2 id="group-info" className="mb-2 text-heading-sm font-bold">
          {t('admin.groups.section_info')}
        </h2>
        <dl className="grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-[minmax(10rem,auto)_1fr]">
          <Info label={t('admin.groups.column_owner')} id="owner">
            <span className="inline-flex items-center gap-2">
              {group.owner_nickname ?? t('admin.groups.no_nickname')}
              <TierBadge tier={ownerTier(group.owner_role)}>
                {t(`admin.members.role_${group.owner_role}` as MessageKey)}
              </TierBadge>
            </span>
          </Info>
          <Info label={t('admin.groups.label_topic')} id="topic">
            <span className="font-mono">{group.topic}</span>
          </Info>
          <Info label={t('admin.groups.column_city')} id="city">
            {group.city_name ?? t('admin.groups.no_city')}
          </Info>
          <Info label={t('admin.groups.column_join_rule')} id="join_rule">
            {t(`admin.groups.join_${group.join_rule}` as MessageKey)}
          </Info>
          <Info label={t('admin.groups.column_post_rule')} id="post_rule">
            {t(`admin.groups.post_${group.post_rule}` as MessageKey)}
          </Info>
          <Info label={t('admin.groups.column_members')} id="member_count">
            <span className="font-mono">
              {group.member_count} / {group.max_members}
            </span>
          </Info>
          <Info label={t('admin.groups.column_created')} id="created">
            {formatDayTime(group.created_at)}
          </Info>
        </dl>
      </section>

      <section aria-labelledby="group-rules" className="mb-6">
        <h2 id="group-rules" className="mb-2 text-heading-sm font-bold">
          {t('admin.groups.section_rules')}
        </h2>
        {group.rules.length === 0 ? (
          <p className="text-body-sm text-fg-2" data-testid="group.no_rules">
            {t('admin.groups.no_rules')}
          </p>
        ) : (
          <ol className="list-decimal pl-5 text-body-sm" data-testid="group.rules">
            {group.rules.map((rule) => (
              <li key={rule.position}>{rule.text}</li>
            ))}
          </ol>
        )}
      </section>

      <section aria-labelledby="group-counts" className="mb-6">
        <h2 id="group-counts" className="mb-2 text-heading-sm font-bold">
          {t('admin.groups.section_counts')}
        </h2>
        <dl className="grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-[minmax(10rem,auto)_1fr]">
          <Info label={t('admin.groups.count_by_role')} id="count_by_role">
            {t('admin.groups.count_roles', {
              owner: counts.by_role.owner,
              admin: counts.by_role.admin,
              member: counts.by_role.member,
            })}
          </Info>
          <Info label={t('admin.groups.count_by_status')} id="count_by_status">
            {statusCounts(counts.by_status)
              .map(([status, n]) => `${t(`admin.groups.member_${status}` as MessageKey)} ${n}`)
              .join(' · ') || '—'}
          </Info>
          <Info label={t('admin.groups.count_flagged')} id="count_flagged">
            {group.flagged_message_count}
          </Info>
          <Info label={t('admin.groups.count_reports')} id="count_reports">
            {group.report_count}
          </Info>
          <Info label={t('admin.groups.count_events')} id="count_events">
            {group.event_count}
          </Info>
        </dl>
        <p className="mt-1 text-caption text-fg-2">{t('admin.groups.no_messages_note')}</p>
      </section>

      <section aria-labelledby="group-members">
        <h2 id="group-members" className="mb-2 text-heading-sm font-bold">
          {t('admin.groups.section_members')}
        </h2>
        <div className="mb-3">
          <SegmentedControl
            label={t('admin.groups.members_filter')}
            value={role}
            onChange={(value) => {
              setCursors([]);
              setRole(value as MemberRoleFilter);
            }}
            options={MEMBER_ROLE_FILTERS.map((value) => ({
              value,
              label: t(`admin.groups.filter_${value}` as MessageKey),
            }))}
            data-testid="group.member_filter"
          />
        </div>
        {members.isPending ? (
          <Loading />
        ) : members.isError ? (
          <LoadFailed
            title={t('admin.groups.members_load_failed')}
            error={members.error}
            onRetry={() => void members.refetch()}
          />
        ) : rows.length === 0 ? (
          <div data-testid="group.members_empty">
            <EmptyState title={t('admin.groups.members_empty')} />
          </div>
        ) : (
          <DataTable
            caption={t('admin.groups.members_caption', { name: group.name })}
            columns={columns}
            rows={rows}
            getRowId={(member) => member.user_id}
            getRowLabel={(member) => memberLabel(member)}
            rowActions={(member) =>
              removable(member) ? (
                <Button
                  variant="destructive-outline"
                  size="compact"
                  onClick={() => setRemoving(member)}
                  data-testid="groups.action.remove-member"
                >
                  {t('admin.groups.remove_member')}
                </Button>
              ) : null
            }
            labels={dataTableLabels<AdminGroupMember>(PAGE_SIZE)}
            data-testid="group.members"
            {...(page && (page.next_cursor || cursors.length > 0)
              ? {
                  pager: {
                    summary: '',
                    hasPrevious: cursors.length > 0,
                    hasNext: page.next_cursor !== null,
                    onPrevious: () => setCursors((list) => list.slice(0, -1)),
                    onNext: () =>
                      page.next_cursor && setCursors((list) => [...list, page.next_cursor!]),
                  },
                }
              : {})}
          />
        )}
      </section>

      {pending ? (
        <GroupActionDialog
          action={pending}
          item={group}
          busy={groupActions.busy}
          onClose={() => setPending(null)}
          onConfirm={(reason) => {
            void groupActions.run(pending, group, reason).then((outcome) => {
              if (outcome !== 'cancelled') setPending(null);
            });
          }}
        />
      ) : null}
      {transferring ? (
        <TransferDialog
          group={group}
          admins={targets}
          busy={memberActions.busy}
          onClose={() => setTransferring(false)}
          onConfirm={(member, reason) => {
            void memberActions.run('transfer', group, member, reason).then((outcome) => {
              if (outcome !== 'cancelled') setTransferring(false);
            });
          }}
        />
      ) : null}
      {removing ? (
        <RemoveMemberDialog
          group={group}
          member={removing}
          busy={memberActions.busy}
          onClose={() => setRemoving(null)}
          onConfirm={(reason) => {
            void memberActions.run('remove-member', group, removing, reason).then((outcome) => {
              if (outcome !== 'cancelled') setRemoving(null);
            });
          }}
        />
      ) : null}
    </>
  );
}
