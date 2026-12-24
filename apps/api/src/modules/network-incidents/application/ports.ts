import type {
  AdminIncident,
  AdminIncidentCreate,
  AdminIncidentListQuery,
  AdminIncidentPage,
  AdminIncidentPatch,
} from '@1minitman/contracts';
import type { AuditContext } from '../../admin-access';

export type IncidentView = AdminIncident;
export type IncidentPage = AdminIncidentPage;
export type IncidentListQuery = AdminIncidentListQuery;
export type IncidentCreateInput = AdminIncidentCreate;
export type IncidentPatchInput = AdminIncidentPatch;

export interface IncidentActor {
  context: AuditContext;
  adminId: string;
}

/** An incident with its version (`updated_at`), the `ETag` of a read and the `If-Match` of a write. */
export interface VersionedIncident {
  incident: IncidentView;
  version: string;
}

export interface Incidents {
  list(query: IncidentListQuery): Promise<IncidentPage>;
  get(id: string): Promise<VersionedIncident>;
  create(actor: IncidentActor, input: IncidentCreateInput): Promise<VersionedIncident>;
  /** Under `If-Match`: `expected` is the version the admin read. */
  patch(
    actor: IncidentActor,
    id: string,
    input: IncidentPatchInput,
    expected: string,
  ): Promise<VersionedIncident>;
}
