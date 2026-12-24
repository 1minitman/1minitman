import type { Catalogue, SetWrite, Writer } from '../domain/options';
import type { PreferencesDocument, PreferencesWrite } from '../domain/preferences';
import type { UpgradeStepRef } from '../domain/upgrade-steps';
import type { Strength } from '@1minitman/db';
import type { StrengthPlan } from './ports';

// Ports of answers, preferences and the pool count (MOD-04-API-02, P-0385). The PostgreSQL side is
// infrastructure/preferences-store.ts.

export type CorePreferences = Omit<PreferencesDocument, 'options' | 'dealbreakers' | 'languages'>;

export interface CountQuery {
  preferences: CorePreferences;
  /** Applied only while the member holds `profile.premium_sections` (TRX-068). */
  dealbreakers: { setKey: string; ids: number[] }[];
  /** `include_international` and the member holds `discovery.international`. */
  international: boolean;
  /** One more than the cap, so the caller can tell "more" (GAP-MOD04-09). */
  limit: number;
}

/** The member's rows inside one member transaction (every method is bound to that member). */
export interface PreferencesTx {
  catalogue(): Promise<Catalogue>;
  writer(): Promise<Writer>;
  knownLanguages(codes: readonly string[]): Promise<Set<string>>;
  replaceAnswers(writes: readonly SetWrite[]): Promise<void>;
  answers(): Promise<Record<string, string[]>>;
  /** The stored profile strength, read only (P-0925). */
  storedStrength(): Promise<number>;
  writePreferences(write: PreferencesWrite): Promise<void>;
  /** Records upgrade flow steps as done, once each (P-0877). */
  completeUpgradeSteps(steps: readonly UpgradeStepRef[]): Promise<void>;
  preferences(): Promise<PreferencesDocument | null>;
  dealbreakerOptions(): Promise<{ setKey: string; ids: number[] }[]>;
  countMatches(query: CountQuery): Promise<number>;
  /** Profile strength recomputed in this transaction (MOD-04-API-01, TRX-069). */
  recomputeStrength(plan: StrengthPlan): Promise<Strength>;
}

export interface PreferencesStore {
  inTransaction<T>(memberId: string, run: (tx: PreferencesTx) => Promise<T>): Promise<T>;
}
