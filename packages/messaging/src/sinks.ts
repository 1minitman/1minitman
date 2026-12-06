import {
  SenderError,
  type EmailMessage,
  type EmailSender,
  type SmsMessage,
  type SmsSender,
} from './ports';

// Senders that reach no vendor: the console sink of local development (`.env.example`: with the
// vendor keys empty, codes are printed instead of sent), the recording sink of tests, and the
// refusing sender of a hosted environment that has no credentials.

export const CONSOLE_PROVIDER = 'console';

/** Where the console sink writes. A function, so the caller decides (and a test can capture). */
export type ConsoleSinkWriter = (line: string) => void;

const write = (out: ConsoleSinkWriter, channel: string, fields: Record<string, string>) => {
  const lines = Object.entries(fields).map(([name, value]) => `  ${name}: ${value}`);
  out([`[console sink] ${channel} not sent (no vendor key set)`, ...lines].join('\n'));
};

/**
 * Local development only: prints the message instead of sending it. The composition root offers
 * it only when `APP_ENV` is `local`; a hosted environment gets `unconfiguredEmailSender()`.
 */
export const createConsoleEmailSender = (out: ConsoleSinkWriter): EmailSender => ({
  provider: CONSOLE_PROVIDER,
  send: (message) => {
    write(out, 'email', { to: message.to, subject: message.subject, text: message.text });
    return Promise.resolve({ provider: CONSOLE_PROVIDER, providerMessageId: crypto.randomUUID() });
  },
});

export const createConsoleSmsSender = (out: ConsoleSinkWriter): SmsSender => ({
  provider: CONSOLE_PROVIDER,
  send: (message) => {
    write(out, 'sms', { to: message.to, body: message.body });
    return Promise.resolve({ provider: CONSOLE_PROVIDER, providerMessageId: crypto.randomUUID() });
  },
});

/** Fails every send and names the settings that are missing. Never a silent success. */
export const unconfiguredEmailSender = (provider: string, missing: string[]): EmailSender => ({
  provider,
  send: () => Promise.reject(new SenderError(provider, 'not_configured', { missing })),
});

export const unconfiguredSmsSender = (provider: string, missing: string[]): SmsSender => ({
  provider,
  send: () => Promise.reject(new SenderError(provider, 'not_configured', { missing })),
});

/** For tests: keeps what was sent, sends nothing. */
export const createRecordingSenders = () => {
  const emails: EmailMessage[] = [];
  const texts: SmsMessage[] = [];
  let n = 0;
  const email: EmailSender = {
    provider: 'recording',
    send: (message) => {
      emails.push(message);
      return Promise.resolve({ provider: 'recording', providerMessageId: `email-${++n}` });
    },
  };
  const sms: SmsSender = {
    provider: 'recording',
    send: (message) => {
      texts.push(message);
      return Promise.resolve({ provider: 'recording', providerMessageId: `sms-${++n}` });
    },
  };
  return { email, sms, emails, texts };
};
