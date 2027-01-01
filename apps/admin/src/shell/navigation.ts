/**
 * The console's navigation, straight from the admin spec (A04 group order, Appendix B routes).
 * `module` is the spec id, `milestone` is when it is built, `permission` is the view permission
 * the API enforces. An item appears here once; the shell and the placeholder page both read it.
 */
import type { MessageKey } from '../lib/i18n';

export interface NavItem {
  /** Catalogue key of the item's name. */
  label: MessageKey;
  to: string;
  module: string;
  milestone: 'M1' | 'M2' | 'M3' | 'M4' | 'M5' | 'M6' | 'M7' | 'M8';
  /** The permission that shows the item; null when every admin has the page. */
  permission: string | null;
  /**
   * Other permissions that also show it, any one being enough: a page whose tabs each need their
   * own (A17's risk tabs, `cases.read` or `network.read`; coordinator, 22 Dec 2026).
   */
  alsoFor?: readonly string[];
  /**
   * Other routes of the same module, with the pages under them: the item stays current there
   * (A05's permissions, matrix and grants pages sit under "Roles" on the boards).
   */
  pages?: readonly string[];
}
export interface NavGroup {
  /** Catalogue key of the group's name. */
  label: MessageKey;
  items: NavItem[];
}

export const NAVIGATION: NavGroup[] = [
  {
    label: 'admin.nav.group_overview',
    items: [
      {
        label: 'admin.nav.overview',
        to: '/overview',
        module: 'A33',
        milestone: 'M8',
        permission: 'analytics.read',
      },
    ],
  },
  {
    label: 'admin.nav.group_members',
    items: [
      {
        label: 'admin.nav.members',
        to: '/members',
        module: 'A09',
        milestone: 'M3',
        permission: 'users.read',
      },
      {
        label: 'admin.nav.members_privacy',
        to: '/members/privacy',
        module: 'A36',
        milestone: 'M8',
        permission: 'privacy.requests',
        // P-1376: the Legal holds tab needs only `privacy.legal_holds`.
        alsoFor: ['privacy.legal_holds'],
      },
    ],
  },
  {
    label: 'admin.nav.group_trust_and_safety',
    items: [
      {
        label: 'admin.nav.safety_badges',
        to: '/safety/badges',
        module: 'A12',
        milestone: 'M4',
        permission: 'badges.review',
      },
      {
        label: 'admin.nav.safety_media',
        to: '/safety/media',
        module: 'A13',
        milestone: 'M4',
        permission: 'media.moderate',
      },
      {
        label: 'admin.nav.safety_cases',
        to: '/safety/cases',
        module: 'A14',
        milestone: 'M4',
        permission: 'cases.read',
      },
      {
        label: 'admin.nav.safety_reports',
        to: '/safety/reports',
        module: 'A14',
        milestone: 'M4',
        permission: 'reports.read',
      },
      {
        label: 'admin.nav.safety_desk',
        to: '/safety/desk',
        module: 'A15',
        milestone: 'M4',
        permission: 'safety.escalations',
      },
      {
        label: 'admin.nav.safety_appeals',
        to: '/safety/appeals',
        module: 'A16',
        milestone: 'M4',
        permission: 'appeals.decide',
      },
      {
        label: 'admin.nav.safety_rules',
        to: '/safety/rules',
        module: 'A17',
        milestone: 'M4',
        permission: 'cases.read',
      },
      {
        label: 'admin.nav.safety_sanctions',
        to: '/safety/sanctions',
        module: 'A16',
        milestone: 'M4',
        permission: 'sanctions.manage',
      },
      {
        label: 'admin.nav.safety_risk',
        to: '/safety/risk',
        module: 'A17',
        milestone: 'M4',
        permission: 'cases.read',
        alsoFor: ['network.read'],
      },
      {
        label: 'admin.nav.safety_macros',
        to: '/safety/macros',
        module: 'A14',
        milestone: 'M4',
        permission: 'macros.manage',
      },
    ],
  },
  {
    label: 'admin.nav.group_revenue',
    items: [
      {
        label: 'admin.nav.revenue_subscriptions',
        to: '/revenue/subscriptions',
        // P-0888: A19's ledger pages share the item (their tabs switch between them).
        pages: [
          '/revenue/subscriptions',
          '/revenue/transactions',
          '/revenue/invoices',
          // P-1311: A19's waiting payments.
          '/revenue/pending',
          // P-0911: A19's operations.
          '/revenue/drift',
          '/revenue/webhooks',
          '/revenue/reconciliation',
        ],
        module: 'A19',
        milestone: 'M5',
        permission: 'billing.read',
      },
      {
        label: 'admin.nav.revenue_refunds',
        to: '/revenue/refunds',
        // P-0890: A20's disputes share the item (its tabs switch between them).
        pages: ['/revenue/refunds', '/revenue/disputes'],
        module: 'A20',
        milestone: 'M5',
        permission: 'billing.read',
      },
      {
        label: 'admin.nav.revenue_plans',
        to: '/revenue/plans',
        // P-1209: A21's plans, prices, entitlements and (P-1226) trials share the item (its tabs).
        pages: ['/revenue/plans', '/revenue/prices', '/revenue/entitlements', '/revenue/trials'],
        module: 'A21',
        milestone: 'M5',
        permission: 'billing.read',
      },
      {
        label: 'admin.nav.revenue_offers',
        // P-0889: A22's flag-off state only (offers.enabled = false; OD-01).
        to: '/revenue/offers',
        module: 'A22',
        milestone: 'M5',
        permission: 'offers.read',
      },
      {
        label: 'admin.nav.revenue_reports',
        to: '/revenue/reports',
        module: 'A23',
        milestone: 'M5',
        permission: 'analytics.read',
      },
    ],
  },
  {
    label: 'admin.nav.group_engagement',
    items: [
      {
        label: 'admin.nav.engagement_groups',
        to: '/engagement/groups',
        module: 'A18',
        milestone: 'M4',
        permission: 'groups.moderate',
      },
      {
        label: 'admin.nav.engagement_catalogues',
        // Opens the first catalogue, as A24d does; every catalogue page marks this item.
        to: '/engagement/catalogues/prompts',
        pages: ['/engagement/catalogues'],
        module: 'A24',
        milestone: 'M6',
        permission: 'catalogues.manage',
      },
      {
        label: 'admin.nav.engagement_tuning',
        to: '/engagement/tuning',
        module: 'A24',
        milestone: 'M6',
        permission: 'config.remote',
      },
      {
        label: 'admin.nav.engagement_spotlight',
        to: '/engagement/spotlight',
        module: 'A24',
        milestone: 'M6',
        permission: 'spotlight.manage',
      },
    ],
  },
  {
    label: 'admin.nav.group_communications',
    items: [
      {
        label: 'admin.nav.comms_templates',
        to: '/comms/templates',
        module: 'A25',
        milestone: 'M6',
        permission: 'notifications.templates',
      },
      {
        label: 'admin.nav.comms_translations',
        to: '/comms/translations',
        module: 'A25',
        milestone: 'M6',
        permission: 'i18n.manage',
      },
      {
        label: 'admin.nav.comms_broadcasts',
        to: '/comms/broadcasts',
        module: 'A26',
        milestone: 'M6',
        permission: 'notifications.broadcast',
      },
    ],
  },
  {
    label: 'admin.nav.group_support',
    items: [
      {
        label: 'admin.nav.support_inbox',
        to: '/support/inbox',
        module: 'A27',
        milestone: 'M6',
        permission: 'support.tickets',
      },
      {
        label: 'admin.nav.support_macros',
        to: '/support/macros',
        module: 'A27',
        milestone: 'M6',
        permission: 'macros.manage',
      },
      {
        label: 'admin.nav.support_help',
        to: '/support/help',
        module: 'A27',
        milestone: 'M6',
        permission: 'help.manage',
      },
      {
        label: 'admin.nav.support_feedback',
        to: '/support/feedback',
        module: 'A27',
        milestone: 'M6',
        permission: 'support.tickets',
      },
    ],
  },
  {
    label: 'admin.nav.group_content_and_cms',
    items: [
      {
        label: 'admin.nav.content_pages',
        to: '/content/pages',
        module: 'A28',
        milestone: 'M6',
        permission: 'content.manage',
      },
      {
        label: 'admin.nav.content_media',
        to: '/content/media',
        module: 'A29',
        milestone: 'M6',
        permission: 'content.manage',
      },
      {
        label: 'admin.nav.content_legal',
        to: '/content/legal',
        module: 'A30',
        milestone: 'M6',
        permission: 'content.manage',
      },
    ],
  },
  {
    label: 'admin.nav.group_platform_and_config',
    items: [
      {
        label: 'admin.nav.platform_flags',
        to: '/platform/flags',
        module: 'A31',
        milestone: 'M7',
        permission: 'config.flags',
      },
      {
        label: 'admin.nav.platform_remote_config',
        to: '/platform/remote-config',
        module: 'A31',
        milestone: 'M7',
        permission: 'config.remote',
      },
      {
        label: 'admin.nav.platform_app_versions',
        to: '/platform/app-versions',
        module: 'A31',
        milestone: 'M7',
        permission: 'config.app_versions',
      },
      {
        label: 'admin.nav.platform_maintenance',
        to: '/platform/maintenance',
        module: 'A31',
        milestone: 'M7',
        permission: 'config.maintenance',
      },
      {
        label: 'admin.nav.platform_markets',
        to: '/platform/markets',
        module: 'A31',
        milestone: 'M7',
        permission: 'config.markets',
      },
      {
        label: 'admin.nav.platform_vendors',
        to: '/platform/vendors',
        module: 'A31',
        milestone: 'M7',
        permission: 'config.vendors',
      },
      {
        label: 'admin.nav.platform_webhooks',
        to: '/platform/webhooks',
        module: 'A31',
        milestone: 'M7',
        permission: 'network.read',
      },
      {
        label: 'admin.nav.platform_jobs',
        to: '/platform/jobs',
        module: 'A31',
        milestone: 'M7',
        permission: 'jobs.read',
      },
    ],
  },
  {
    label: 'admin.nav.group_network_and_security',
    items: [
      {
        label: 'admin.nav.network',
        to: '/network',
        module: 'A32',
        milestone: 'M7',
        permission: 'network.read',
      },
      {
        label: 'admin.nav.platform_rate_limits',
        to: '/platform/rate-limits',
        module: 'A31',
        milestone: 'M7',
        permission: 'security.rate_limits',
      },
    ],
  },
  {
    label: 'admin.nav.group_analytics',
    items: [
      {
        label: 'admin.nav.analytics',
        to: '/analytics',
        module: 'A34',
        milestone: 'M8',
        permission: 'analytics.read',
      },
      {
        label: 'admin.nav.analytics_research',
        to: '/analytics/research',
        module: 'A35',
        milestone: 'M8',
        permission: 'research.manage',
      },
    ],
  },
  {
    label: 'admin.nav.group_admin_and_access',
    items: [
      {
        label: 'admin.nav.access_admins',
        to: '/access/admins',
        module: 'A08',
        milestone: 'M2',
        permission: 'admins.read',
      },
      {
        label: 'admin.nav.access_roles',
        to: '/access/roles',
        module: 'A05',
        milestone: 'M2',
        permission: 'roles.read',
        pages: ['/access/roles', '/access/permissions', '/access/matrix', '/access/grants'],
      },
      {
        // Every admin sees their own requests and those waiting for them; everyone's needs
        // `approvals.read` (A06).
        label: 'admin.nav.access_approvals',
        to: '/access/approvals',
        module: 'A06',
        milestone: 'M2',
        permission: null,
      },
      {
        label: 'admin.nav.access_audit',
        to: '/access/audit',
        module: 'A07',
        milestone: 'M2',
        permission: 'audit.read',
      },
      {
        // Every admin sees their own sessions here; everyone's needs `admins.manage` (A03).
        label: 'admin.nav.access_sessions',
        to: '/access/sessions',
        module: 'A03',
        milestone: 'M2',
        permission: null,
      },
      {
        // A03e, a page of "Sessions & security" on the boards (its sub-tabs link the two); its
        // own item because it needs `audit.read`, which the sessions page does not.
        label: 'admin.nav.access_sign_in_log',
        to: '/access/sign-in-log',
        module: 'A03',
        milestone: 'M2',
        permission: 'audit.read',
      },
    ],
  },
];

export const findNavItem = (path: string): NavItem | undefined =>
  NAVIGATION.flatMap((group) => group.items).find((item) => item.to === path);
