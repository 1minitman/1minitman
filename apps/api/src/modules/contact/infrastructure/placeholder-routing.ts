import type { Environment } from '@1minitman/contracts';
import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { ContactTicketOpener, SafetyCaseOpener } from '../application/submit';

// The routing ports' placeholders (MOD-14-API-07, P-0565; GAP-MOD14-31; coordinator, 15 Dec
// 2026): the ticket desk and MOD-09's case port are wired by the second lander. Until then nothing
// is opened and the row stays `new` for the A29 inbox. Outside production the row is marked
// `routed_to = 'placeholder'`, so a test environment shows where routing would have run.

const markPlaceholder = async (appEnv: Environment, tx: Tx, submissionId: string) => {
  if (appEnv === 'production') return;
  await tx.execute(sql`
    UPDATE contact_submissions SET routed_to = 'placeholder'
     WHERE id = ${submissionId}::uuid AND routed_to IS NULL`);
};

export const placeholderTicketOpener = (appEnv: Environment): ContactTicketOpener => ({
  open: async (tx, input) => {
    await markPlaceholder(appEnv, tx, input.submissionId);
    return null;
  },
});

export const placeholderCaseOpener = (appEnv: Environment): SafetyCaseOpener => ({
  open: async (tx, input) => {
    await markPlaceholder(appEnv, tx, input.submissionId);
    return null;
  },
});
