import type { ProfileChange } from '../domain/profile';
import type { StrengthInputs } from '../domain/strength';

/** One member's profile row with its languages, as stored. */
export interface ProfileRow {
  nickname: string;
  nickname_is_default: boolean;
  nickname_changed_at: string | null;
  intention: string;
  bio: string | null;
  height_cm: number | null;
  relationship_history: string | null;
  job_title: string | null;
  employer: string | null;
  show_employer: boolean;
  industry_id: number | null;
  profile_strength: number;
  premium_sections_done: string[];
  version: number;
  languages: string[];
}

export interface MediaSlotRow {
  media_id: string;
  kind: 'photo' | 'clip';
  position: number;
  is_main: boolean;
  status: string;
  face_match: string;
  moderation_status: string;
  hidden_reason: string | null;
}

export type ProfileUpdate =
  { outcome: 'updated'; version: number } | { outcome: 'stale' | 'missing' };

/** What profile strength needs to know about the member's plan. */
export interface StrengthPlan {
  photosMax: number;
  premiumSections: boolean;
}

/** The member's rows inside one member transaction (every method is bound to that member). */
export interface ProfileTx {
  locale(): Promise<string>;
  profile(): Promise<ProfileRow | null>;
  mediaSlots(): Promise<MediaSlotRow[]>;
  promptPositions(): Promise<number[]>;
  upgradeProgress(): Promise<{ premium: string[]; gold: string[] }>;
  strengthInputs(plan: StrengthPlan): Promise<StrengthInputs>;
  config(key: string): Promise<unknown>;
  knownLanguages(codes: readonly string[]): Promise<Set<string>>;
  industryExists(id: number): Promise<boolean>;
  update(expected: number, change: ProfileChange): Promise<ProfileUpdate>;
  writeStrength(score: number): Promise<void>;
}

export interface ProfileStore {
  inTransaction<T>(memberId: string, run: (tx: ProfileTx) => Promise<T>): Promise<T>;
}
