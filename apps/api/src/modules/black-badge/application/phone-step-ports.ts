import type { Tx } from '@1minitman/db';
import type { BadgePhoneChannel, PhoneType } from '../domain/phone-step';

// Ports of the Black Badge phone step (MOD-06-API-03). One ports file per task.

/**
 * The number's line type (rule 5). PLACEHOLDER until the owner picks a lookup vendor
 * (GAP-MOD06-14): `unknown` outside production, a refusal in production.
 */
export interface NumberTypeLookup {
  lookup(e164: string): Promise<{ type: PhoneType; carrier: string | null }>;
}

/** What `start` sent a code to, kept until `confirm` (the challenge holds only a hash of it). */
export interface PendingPhone {
  memberId: string;
  e164: string;
  channel: BadgePhoneChannel;
  type: PhoneType;
  carrier: string | null;
}

export interface PendingPhones {
  put(challengeId: string, pending: PendingPhone, seconds: number): Promise<void>;
  get(challengeId: string): Promise<PendingPhone | null>;
  drop(challengeId: string): Promise<void>;
}

/** Sends the code (MOD-03's `CodePhoneSender` with purpose `phone_verify`). */
export interface BadgeCodeSender {
  send(input: {
    to: string;
    channel: BadgePhoneChannel;
    code: string;
    purpose: 'phone_verify';
    locale: 'en' | 'pcm' | 'fr';
    expiresAt: Date;
  }): Promise<void>;
}

/** MOD-06-API-02's application tracking (P-0410), in the step's own member transaction. */
export interface BadgeTracking {
  ensureDraft(
    tx: Tx,
    memberId: string,
    badgeContext?: unknown,
  ): Promise<{ id: string; created: boolean } | null>;
  markStepDone(tx: Tx, memberId: string, step: 'phone' | 'face_check'): Promise<void>;
  /** The open application as `GET /v1/badge` shows it, or null. */
  readApplicationView(tx: Tx, memberId: string): Promise<BadgeApplicationView | null>;
}

/** `BadgeApplicationSchema` (MOD-06-API-01). */
export interface BadgeApplicationView {
  id: string;
  status: string;
  steps_done: string[];
  current_step: string;
  trigger_surface: string | null;
  fix_step: string | null;
  submitted_at: string | null;
  sla_due_at: string | null;
}

/** The phone step's rows inside one member transaction (bound to that member). */
export interface PhoneStepTx {
  locale(): Promise<'en' | 'pcm' | 'fr'>;
  /** Another account holds this number verified (`uq_phone_one_account`). */
  numberHeldByAnother(e164: string): Promise<boolean>;
  countryOf(e164: string): Promise<string | null>;
  /**
   * The number becomes the member's current one, verified: any other current number is released
   * first. Null when another account verified it in between (the unique index).
   */
  saveVerified(input: {
    e164: string;
    country: string;
    channel: BadgePhoneChannel;
    type: PhoneType;
    carrier: string | null;
  }): Promise<{ verifiedAt: string; dialCode: string } | null>;
  recordVerification(applicationId: string | null): Promise<void>;
  tx: Tx;
}

export interface PhoneStepStore {
  inTransaction<T>(memberId: string, run: (tx: PhoneStepTx) => Promise<T>): Promise<T>;
}
