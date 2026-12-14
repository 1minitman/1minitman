// The Black Badge auto-decision rules (MOD-06-WRK-01, P-0418, TRX-230; plan §6 `badge.autodecide`;
// GAP-MOD06-26, coordinator 12 Dec 2026). Pure: the job reads the signals, this decides.
//
// The owner sets `badge.autodecide_rules` (TRX-101). While it is null, invalid or sets no rule, every
// application goes to a human. With rules set, an application is approved only when every set rule
// passes on a signal that exists; a missing signal goes to a human. Two hard stops no rule value can
// override: a face link to a banned or ban-retained account, or a liveness session sent to manual
// review; and a fraud flag on the member.

export const DEVICE_INTEGRITY_RANK = {
  meets_strong: 3,
  meets_device: 2,
  meets_basic: 1,
  failed: 0,
} as const;

export type DeviceIntegrity = keyof typeof DEVICE_INTEGRITY_RANK;

export interface AutodecideRules {
  /** A `pass` liveness session for the application, and none in review. */
  requireLivenessPass: boolean;
  /** No unreviewed face link at or above this confidence (0–1); null: off. */
  maxDuplicateFaceConfidence: number | null;
  /** The member's newest device verdict at least this; null: off. */
  minDeviceIntegrity: DeviceIntegrity | null;
}

/** The rules from the key's value, or null (every application to a human). */
export const parseRules = (value: unknown): AutodecideRules | null => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const liveness = v.require_liveness_pass ?? null;
  const face = v.max_duplicate_face_confidence ?? null;
  const device = v.min_device_integrity ?? null;
  if (liveness !== null && typeof liveness !== 'boolean') return null;
  if (face !== null && (typeof face !== 'number' || !(face >= 0 && face <= 1))) return null;
  if (
    device !== null &&
    !(['meets_strong', 'meets_device', 'meets_basic'] as unknown[]).includes(device)
  ) {
    return null;
  }
  const rules: AutodecideRules = {
    requireLivenessPass: liveness === true,
    maxDuplicateFaceConfidence: face as number | null,
    minDeviceIntegrity: device as DeviceIntegrity | null,
  };
  const anySet =
    rules.requireLivenessPass ||
    rules.maxDuplicateFaceConfidence !== null ||
    rules.minDeviceIntegrity !== null;
  return anySet ? rules : null;
};

/** What the job read about one application and its member. */
export interface AutodecideSignals {
  /** The application has a `pass` liveness session. */
  livenessPassed: boolean;
  /** A session of the application is in `review` or was sent to manual review. */
  livenessInReview: boolean;
  /** The highest confidence among the member's unreviewed face links; null with none. */
  maxFaceLinkConfidence: number | null;
  /** A face link to a banned or ban-retained account, or one confirmed as a duplicate. */
  faceLinkToBanned: boolean;
  /** `is_fraud` on any of the member's applications, or a fraud review case opened for them. */
  fraudFlag: boolean;
  /** The member's newest device's verdict; null when none or `unavailable`. */
  deviceIntegrity: DeviceIntegrity | null;
}

export interface AutodecideVerdict {
  approve: boolean;
  /** Why a human decides; empty when approved. */
  reasons: string[];
  /** `badge_applications.risk_score`: the highest unreviewed face-link confidence, else 0. */
  riskScore: number;
}

export const evaluate = (rules: AutodecideRules, s: AutodecideSignals): AutodecideVerdict => {
  const reasons: string[] = [];
  if (s.faceLinkToBanned) reasons.push('face_link_banned');
  if (s.livenessInReview) reasons.push('liveness_manual_review');
  if (s.fraudFlag) reasons.push('fraud_flag');
  if (rules.requireLivenessPass && !s.livenessPassed) reasons.push('liveness_not_passed');
  if (
    rules.maxDuplicateFaceConfidence !== null &&
    s.maxFaceLinkConfidence !== null &&
    s.maxFaceLinkConfidence >= rules.maxDuplicateFaceConfidence
  ) {
    reasons.push('duplicate_face');
  }
  if (rules.minDeviceIntegrity !== null) {
    if (s.deviceIntegrity === null) reasons.push('device_unknown');
    else if (
      DEVICE_INTEGRITY_RANK[s.deviceIntegrity] < DEVICE_INTEGRITY_RANK[rules.minDeviceIntegrity]
    ) {
      reasons.push('device_integrity');
    }
  }
  return { approve: reasons.length === 0, reasons, riskScore: s.maxFaceLinkConfidence ?? 0 };
};
