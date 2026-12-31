import type { MeetupWrite } from '@1minitman/db';
import { ProblemError } from '../../../platform/errors';
import type { SmsGate } from '../../member-identity';
import { problemFor } from './meetups';

// LG4's trusted contacts (MOD-13-API-05, P-0568; plan §4.1, rules 13–15; TRX-353). Adds and removes
// are migration 0165's definers; the list is read under 0080's own-row policy. A contact's number
// is the member's own data and goes back to them alone; it is never logged (rule 28): no error,
// log line or problem detail here carries it.
// P-1283 (TRX-1057; TRX-019, GAP-MOD13-08): adding a contact writes the member's consent record
// (kind `trusted_contact`, screen LG4, `granted`) in the same transaction, with the Privacy Policy
// version MOD-03's legal read serves in the member's locale (as GAP-MOD16-25's switches do) and the
// request's address and user agent. Removing the member's last live contact writes `withdrawn`
// with the version the latest grant carried (coordinator's ruling, 30 Dec 2026). A consent record
// names no contact: the contact's own consent is their YES reply.

/** The request a consent record is written from. */
export interface ConsentOrigin {
  ip: string | null;
  userAgent: string | null;
}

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
    consent: ConsentOrigin & { version: string },
  ): Promise<MeetupWrite<string>>;
  remove(memberId: string, contactId: string, origin: ConsentOrigin): Promise<MeetupWrite<void>>;
  /** The member's locale (`users.locale`), or null when there is no live account. */
  locale(memberId: string): Promise<string | null>;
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
  /** The Privacy Policy version served in a locale, or null when none is published. */
  privacyVersion: (locale: string) => Promise<string | null>;
  /**
   * P-1365 (GAP-MOD13-11): `trusted_contact.updated` to the member after an add or a remove that
   * changed the contact's status has committed. Absent, no frame goes; a failure never fails the
   * request.
   */
  updated?: (memberId: string, contactId: string, status: string) => Promise<void>;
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
    origin: ConsentOrigin,
  ) => {
    // The consent record's version first, so a refusal here counts no text and writes nothing.
    const locale = await deps.store.locale(memberId);
    if (locale === null) throw new ProblemError('unauthenticated');
    const version = await deps.privacyVersion(locale);
    if (!version) throw new ProblemError('dependency_unavailable');
    if (deps.smsGate) {
      await deps.smsGate.count(await deps.smsGate.country(body.phone, 'phone'));
    }
    const written = await deps.store.add(
      memberId,
      {
        name: body.name,
        phone: body.phone,
        channel: body.channel,
        relationship: body.relationship ?? null,
      },
      { version, ...origin },
    );
    if (!written.ok) throw problemFor(written.refusal);
    const row = await deps.store.read(memberId, written.value);
    if (!row) throw new ProblemError('not_found');
    try {
      await deps.updated?.(memberId, row.id, row.status);
    } catch {
      // Best effort (P-1365): a frame never fails the request.
    }
    return contactView(row);
  };

  /** DELETE /v1/me/trusted-contacts/{id} (TRX-037): safe to repeat; live shares revoked. */
  const remove = async (memberId: string, contactId: string, origin: ConsentOrigin) => {
    // P-1365: a remove that finds the contact already removed changes nothing and tells nobody.
    const before = deps.updated ? await deps.store.read(memberId, contactId) : null;
    const written = await deps.store.remove(memberId, contactId, origin);
    if (!written.ok) throw problemFor(written.refusal);
    if (before && before.status !== 'removed') {
      try {
        await deps.updated?.(memberId, contactId, 'removed');
      } catch {
        // Best effort (P-1365): a frame never fails the request.
      }
    }
  };

  return { list, add, remove };
};

export type TrustedContacts = ReturnType<typeof createTrustedContacts>;
