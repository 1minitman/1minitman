import type {
  AdminMacroCreateSchema,
  AdminMacroListQuerySchema,
  AdminMacroPatchSchema,
  AdminMacroSchema,
  AdminSanctionReasonCreateSchema,
  AdminSanctionReasonPatchSchema,
  AdminSanctionReasonSchema,
} from '@1minitman/contracts';
import type { z } from 'zod';
import type { AuditContext } from '../../admin-access';
import type { ReasonRow } from '../domain/catalogue';

// The ports of A17 reason codes and A14 safety macros (MOD-09-API-09c, P-0501; TRX-290).

export type ReasonView = z.input<typeof AdminSanctionReasonSchema>;
export type ReasonCreateInput = z.output<typeof AdminSanctionReasonCreateSchema>;
export type ReasonPatchInput = z.output<typeof AdminSanctionReasonPatchSchema>;
export type MacroView = z.input<typeof AdminMacroSchema>;
export type MacroListQuery = z.output<typeof AdminMacroListQuerySchema>;
export type MacroCreateInput = z.output<typeof AdminMacroCreateSchema>;
export type MacroPatchInput = z.output<typeof AdminMacroPatchSchema>;

/** Reason codes are read here; changes go through the approval executors. */
export interface ReasonStore {
  list(): Promise<ReasonView[]>;
  /** The reason's current ETag token; 404 when there is no such sanction code. */
  etag(code: string): Promise<string>;
}

/** The fields a reason change writes, merged over the stored row for an update. */
export interface ReasonChange {
  code: string;
  category: ReasonRow['category'];
  label_key: string;
  member_message_key: string | null;
  is_permanent: boolean;
  is_active: boolean;
  sort: number;
  member_warning_key: string | null;
}

export interface FieldRefusal {
  code: 'validation' | 'duplicate' | 'illegal_state' | 'not_found';
  details?: Record<string, unknown>;
}

/** Safety macros (`admin_macros` of domain `safety`); each write audited in its transaction. */
export interface MacroStore {
  list(query: MacroListQuery): Promise<MacroView[]>;
  create(context: AuditContext, input: MacroCreateInput): Promise<MacroView>;
  update(
    context: AuditContext,
    id: string,
    expected: string,
    input: MacroPatchInput,
  ): Promise<MacroView>;
  remove(context: AuditContext, id: string): Promise<'deleted' | 'deactivated'>;
}
