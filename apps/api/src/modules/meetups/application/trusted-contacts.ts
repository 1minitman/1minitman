import type { MeetupWrite } from '@1minitman/db';
import { ProblemError } from '../../../platform/errors';
import type { SmsGate } from '../../member-identity';
import { problemFor } from './meetups';

// LG4's trusted contacts (MOD-13-API-05, P-0568; plan §4.1, rules 13–15; TRX-353). Adds and removes
// are migration 0165's definers; the list is read under 0080's own-row policy. A contact's number
// is the member's own data and goes back to them alone; it is never logged (rule 28): no error,
// log line or problem detail here carries it.

export interface TrustedContactRow {
  id: string;
  name: string;
  phone: string;
  channel: 'sms' | 'whatsapp';
  relationship: string | null;
  status: string;
  optedInAt: string | null;
  createdAt: string;
}

export interface TrustedContactsStore {
  /** The member's live contacts (not removed), oldest first. */
  list(memberId: string): Promise<TrustedContactRow[]>;
  read(memberId: string, contactId: string): Promise<TrustedContactRow | null>;
  add(
    memberId: string,
    input: {
      name: string;
      phone: string;
      channel: 'sms' | 'whatsapp';
      relationship: string | null;
    },
  ): Promise<MeetupWrite<string>>;
  remove(memberId: string, contactId: string): Promise<MeetupWrite<void>>;
}

export const contactView = (c: TrustedContactRow) => ({
  id: c.id,
  name: c.name,
  phone: c.phone,
  channel: c.channel,
  relationship: c.relationship,
  status: c.status,
  opted_in_at: c.optedInAt,
  created_at: c.createdAt,
});

export interface TrustedContactsDeps {
  store: TrustedContactsStore;
  /**
   * P-1051 (TRX-827): each add queues a paid text (SMS or WhatsApp) to the contact: the number's
   * country must be in `sms.allowed_countries` (422 `not_allowed`), and the text counts
   * `sms.country` and `sms.global` (429 over either; 503 when the limiter cannot answer), before
   * anything is written. Absent (tests of the store), no check.
   */
  smsGate?: SmsGate;
}

export const createTrustedContacts = (deps: TrustedContactsDeps) => {
  /** GET /v1/me/trusted-contacts. */
  const list = async (memberId: string) => ({
    items: (await deps.store.list(memberId)).map(contactView),
  });

  /** POST /v1/me/trusted-contacts (rules 13, 14): waiting for YES, one opt-in queued. */
  const add = async (
    memberId: string,
    body: {
      name: string;
      phone: string;
      channel: 'sms' | 'whatsapp';
      relationship?: string | undefined;
    },
  ) => {
    if (deps.smsGate) {
      await deps.smsGate.count(await deps.smsGate.country(body.phone, 'phone'));
    }
    const written = await deps.store.add(memberId, {
      name: body.name,
      phone: body.phone,
      channel: body.channel,
      relationship: body.relationship ?? null,
    });
    if (!written.ok) throw problemFor(written.refusal);
    const row = await deps.store.read(memberId, written.value);
    if (!row) throw new ProblemError('not_found');
    return contactView(row);
  };

  /** DELETE /v1/me/trusted-contacts/{id} (TRX-037): safe to repeat; live shares revoked. */
  const remove = async (memberId: string, contactId: string) => {
    const written = await deps.store.remove(memberId, contactId);
    if (!written.ok) throw problemFor(written.refusal);
  };

  return { list, add, remove };
};

export type TrustedContacts = ReturnType<typeof createTrustedContacts>;
