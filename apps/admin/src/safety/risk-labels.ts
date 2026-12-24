import { t } from '../lib/i18n';
import type { BlockSurface, LinkReview, LinkType, RiskTab, TriFilter } from '../lib/risk';

// A17's labels (P-0795). A device's risk reasons have no catalogue yet: they are shown as their
// codes (GAP-MOD09-96).

export const riskTabLabel = (tab: RiskTab) => t(`admin.risk.tab_${tab}`);
export const surfaceLabel = (surface: BlockSurface) => t(`admin.risk.surface_${surface}`);
export const linkTypeLabel = (type: LinkType) => t(`admin.risk.link_type_${type}`);
export const reviewLabel = (review: LinkReview) => t(`admin.risk.review_${review}`);

/** Yes, no, or unknown when the lookup had no answer. */
export const flagText = (value: boolean | null) =>
  t(value === null ? 'admin.risk.unknown' : value ? 'admin.risk.yes' : 'admin.risk.no');

export const triFilterLabel = (value: TriFilter) =>
  t(value === '' ? 'admin.risk.any' : value === 'true' ? 'admin.risk.yes' : 'admin.risk.no');
