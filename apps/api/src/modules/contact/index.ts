// Website contact submissions and safety reports (MOD-14-API-07, P-0565; TRX-350): stored first,
// then their uploads and acknowledgement (W04, W05); the worker routes them (P-0640, TRX-424).
export {
  submit,
  addressDigest,
  HELD_RATE_LIMIT,
  PAYLOAD_COLUMN,
  RECIPIENT_COLUMN,
} from './application/submit';
export type {
  ContactDeps,
  ContactStore,
  NewSubmission,
  SubmissionInput,
  SubmissionTx,
} from './application/submit';
export {
  CONTACT_KEYS,
  checkUploadList,
  parseContactLimits,
  planAcknowledgement,
  planUploads,
} from './domain/rules';
export type { ContactForm, ContactLimits, UploadPlan, UploadRow } from './domain/rules';
export { mountContactRoutes } from './http/contact-routes';
export type { ContactRouteDeps } from './http/contact-routes';
export { postgresContactStore } from './infrastructure/contact-store';
