import type {
  AdminLegalAcceptanceSchema,
  AdminLegalCreateSchema,
  AdminLegalDiffSchema,
  AdminLegalDocumentSchema,
  AdminLegalPatchSchema,
  ProblemCode,
} from '@1minitman/contracts';
import type { z } from 'zod';
import type { ListPage, ListQuery } from '../../../platform/pagination';
import type { AuditContext } from '../../admin-access';

// The ports of A30 legal authoring (MOD-16-API-01): what the routes need of the store.

export type LegalRow = z.infer<typeof AdminLegalDocumentSchema>;
export type LegalCreate = Omit<z.infer<typeof AdminLegalCreateSchema>, 'reason'>;
export type LegalPatch = Omit<z.infer<typeof AdminLegalPatchSchema>, 'reason'>;
export type LegalDiff = z.infer<typeof AdminLegalDiffSchema>;
export type LegalAcceptance = z.infer<typeof AdminLegalAcceptanceSchema>;
export type LegalPage = ListPage & { items: LegalRow[] };

export type Refusal = { ok: false; code: ProblemCode; details?: Record<string, unknown> };
export type Result<T> = { ok: true; value: T } | Refusal;

export interface LegalRepository {
  list(query: ListQuery & { kind?: string; locale?: string }): Promise<LegalPage>;
  create(context: AuditContext, values: LegalCreate): Promise<Result<LegalRow>>;
  /** A draft only; `expected` is the `If-Match` token. */
  update(
    context: AuditContext,
    id: string,
    expected: string,
    changes: LegalPatch,
  ): Promise<Result<LegalRow>>;
  /**
   * Rule 6 (MOD-16-API-01b; GAP-MOD16-18): records the native review of a pcm or fr draft as the
   * context's admin.
   */
  nativeReview(context: AuditContext, id: string): Promise<Result<LegalRow>>;
  diff(id: string, against: string | undefined): Promise<Result<LegalDiff>>;
  acceptance(id: string): Promise<Result<LegalAcceptance>>;
}
