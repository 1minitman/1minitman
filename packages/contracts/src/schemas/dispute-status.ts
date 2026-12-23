// A dispute's states, Flutterwave's chargeback as `disputes.status` stores it (`dispute_status_t`).
// Shared by A20's dispute schemas (admin-billing) and A14's chargeback review case (admin-safety,
// P-0870, MOD-10 rule 23).

export const DISPUTE_STATUSES = [
  'needs_response',
  'under_review',
  'won',
  'lost',
  'closed',
] as const;
