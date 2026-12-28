import { LegalDocumentSchema } from '@1minitman/contracts';
import type { Locale } from '@1minitman/i18n';
import { z } from 'zod';
import { unsignedApi } from './auth/session';
import { parseResponse } from './api';
import { defineKey, kv, type Kv } from './storage/kv';

/**
 * The legal documents the app opens in place (P-1111, TRX-885; Apple 5.1.1(i)): Terms (LG1),
 * Privacy Policy (LG2) and Community Guidelines (LG3), read-only, from `GET /v1/legal/{kind}`
 * (MOD-03-API-03c), the published version in the member's language, else English. The route needs
 * no session, so A5 opens them before sign-up on the unsigned client. Only reading: no consent is
 * written here and no other MOD-16 screen or call is used (owner, 28 Dec 2026, rule 1 waived for
 * this view only).
 *
 * The last copy read of each document is kept on the device (public text, no personal data;
 * 1MM-STD-12 section 3.1), so offline the screen still shows it with its version.
 */
export const LEGAL_VIEW_KINDS = ['terms', 'privacy', 'guidelines'] as const;
export type LegalViewKind = (typeof LEGAL_VIEW_KINDS)[number];
export type LegalDocument = z.infer<typeof LegalDocumentSchema>;

export const isLegalViewKind = (value: unknown): value is LegalViewKind =>
  typeof value === 'string' && (LEGAL_VIEW_KINDS as readonly string[]).includes(value);

/** The screen of each document: `/legal/terms`, `/legal/privacy`, `/legal/guidelines`. */
export const legalRoute = (kind: LegalViewKind) => `/legal/${kind}`;

/** Under the `legal` root, so it is read as reference text (`query-families.ts`). */
export const legalDocumentKey = (kind: LegalViewKind, locale: Locale) =>
  ['legal', 'document', kind, locale] as const;

const SavedSchema = z.record(z.string(), LegalDocumentSchema);
export const LEGAL_SAVED_KEY = defineKey('legal.saved.v1', SavedSchema, {});

const savedName = (kind: LegalViewKind, locale: Locale) => `${kind}:${locale}`;

/** The copy kept from the last read of this document in this language, or undefined. */
export const savedLegalDocument = (
  kind: LegalViewKind,
  locale: Locale,
  store: Kv = kv,
): LegalDocument | undefined => store.get(LEGAL_SAVED_KEY)[savedName(kind, locale)];

/** Reads the document in force on the generated member client and keeps it for offline. */
export const readLegalDocument = async (
  kind: LegalViewKind,
  locale: Locale,
  store: Kv = kv,
): Promise<LegalDocument> => {
  const { data } = await unsignedApi.GET('/v1/legal/{kind}', {
    params: { path: { kind }, query: { locale } },
  });
  const document = parseResponse(LegalDocumentSchema, data);
  store.set(LEGAL_SAVED_KEY, {
    ...store.get(LEGAL_SAVED_KEY),
    [savedName(kind, locale)]: document,
  });
  return document;
};
