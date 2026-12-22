import type { AppealStatus, SanctionKind } from '../lib/appeals';
import { t, type MessageKey } from '../lib/i18n';

// A16's words for an appeal's status and what it is about (MOD-09-ADM-03, P-0793). The original
// action and the history use A14's action words (`admin.case_record.action_*`).

export const appealStatusLabel = (status: AppealStatus) =>
  t(`admin.appeals.status_${status}` as MessageKey);

export const sanctionKindLabel = (kind: SanctionKind) =>
  t(`admin.appeals.sanction_${kind}` as MessageKey);

export const actionLabel = (action: string) =>
  t(`admin.case_record.action_${action}` as MessageKey);
