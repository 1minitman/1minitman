export { DEFAULT_SEND_TIMEOUT_MS, sendTimeoutOf, type SendTimeout } from './http';
export { SenderError } from './ports';
export type {
  EmailMessage,
  EmailSender,
  PushDataValue,
  PushMessage,
  PushSender,
  PushReceipt,
  PushTicket,
  PushTicketError,
  SendFailure,
  SendOptions,
  SendResult,
  SmsMessage,
  SmsSender,
} from './ports';
export { chooseEmailCopy, emailCopyKeys } from './email-copy';
export type { EmailCopyChoice } from './email-copy';
export { argumentsOf, buildLink, plainValues, renderCopy } from './render';
export type { Copy, Link, Rendered } from './render';
export { smsSegments } from './sms-segments';
export type { SmsSegments } from './sms-segments';
export {
  createExpoPushSender,
  EXPO_BATCH_MAX,
  EXPO_PROVIDER,
  EXPO_PUSH_URL,
  EXPO_RECEIPT_KEPT_MS,
  EXPO_RECEIPT_READY_AFTER_MS,
  EXPO_RECEIPTS_MAX,
} from './expo';
export type { ExpoConfig } from './expo';
export { createResendEmailSender, RESEND_API_URL, RESEND_PROVIDER } from './resend';
export type { ResendConfig } from './resend';
export {
  CONSOLE_PROVIDER,
  createConsoleEmailSender,
  createConsoleSmsSender,
  createRecordingSenders,
  unconfiguredEmailSender,
  unconfiguredSmsSender,
} from './sinks';
export type { ConsoleSinkWriter } from './sinks';
export { createTermiiSmsSender, TERMII_PROVIDER } from './termii';
export type { TermiiChannel, TermiiConfig } from './termii';
export {
  createTwilioSmsSender,
  TWILIO_API_URL,
  TWILIO_PERMANENT_CODES,
  TWILIO_PROVIDER,
} from './twilio';
export type { TwilioConfig, TwilioSender } from './twilio';
export { escapeHtml, renderEmailLayout } from './email-layout';
export type { EmailLayoutInput, EmailLegal } from './email-layout';
