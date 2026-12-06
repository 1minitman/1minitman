export { DEFAULT_SEND_TIMEOUT_MS } from './http';
export { SenderError } from './ports';
export type {
  EmailMessage,
  EmailSender,
  SendFailure,
  SendOptions,
  SendResult,
  SmsMessage,
  SmsSender,
} from './ports';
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
