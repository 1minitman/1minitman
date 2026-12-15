import type {
  AppealActor,
  AppealDecided,
  AppealStore,
  AppealDecideInput,
  AppealDetailView,
  AppealEvidenceView,
  AppealListQuery,
  AppealPage,
} from './ports';

// A16 appeals as a service (MOD-09-API-08, P-0494; TRX-284): the config each call needs, read per
// request, then the store's transaction.

export interface SafetyAppeals {
  list(actor: AppealActor, query: AppealListQuery): Promise<AppealPage>;
  detail(actor: AppealActor, appealId: string): Promise<AppealDetailView>;
  claim(actor: AppealActor, appealId: string): Promise<AppealDetailView>;
  decide(actor: AppealActor, appealId: string, input: AppealDecideInput): Promise<AppealDecided>;
  evidence(actor: AppealActor, appealId: string): Promise<AppealEvidenceView>;
}

export interface SafetyAppealsDeps {
  store: AppealStore;
  config: {
    /** `appeals.sla_hours` (rule 23). */
    slaHours(): Promise<number>;
    /** `cases.claim_timeout_minutes` (rule 14). */
    claimTimeoutMinutes(): Promise<number>;
    /** `evidence.viewer_idle_minutes` (A14, migration 0097). */
    viewerIdleMinutes(): Promise<number>;
  };
}

export const createSafetyAppeals = ({ store, config }: SafetyAppealsDeps): SafetyAppeals => ({
  list: async (actor, query) => store.list(actor, query, await config.slaHours()),
  detail: async (actor, appealId) => store.detail(actor, appealId, await config.slaHours()),
  claim: async (actor, appealId) =>
    store.claim(actor, appealId, await config.slaHours(), await config.claimTimeoutMinutes()),
  decide: async (actor, appealId, input) =>
    store.decide(actor, appealId, input, await config.slaHours()),
  evidence: async (actor, appealId) =>
    store.evidence(actor, appealId, await config.slaHours(), await config.viewerIdleMinutes()),
});
