import {
  createResendEmailSender,
  sendTimeoutOf,
  type EmailSender,
  type SendTimeout,
} from '@1minitman/messaging';
import type { AlertChannel } from './deliver';

// The two external alert channels (P-1087, TRX-863; TRX-097): the on-call e-mail alias through
// Resend, and a team chat's incoming webhook as a generic JSON `{ "text": … }` POST, the shape
// Slack, Google Chat and Teams incoming webhooks take (coordinator, 26 Dec 2026: no
// product-specific code). Each is built only when its settings are set; otherwise it is off, and
// outside local the worker warns once at startup with the missing names. The webhook URL is a
// secret: it is never logged, and a failure is reported by its label only.

export type ProcessEnv = Record<string, string | undefined>;

const setting = (env: ProcessEnv, name: string) => env[name]?.trim() || undefined;

/** E-mail to the alias; the event's digest is Resend's idempotency key (one mail per event). */
export const emailChannel = (sender: EmailSender, to: string): AlertChannel => ({
  name: 'email',
  async send(event, message) {
    await sender.send({
      to,
      subject: message.subject,
      text: message.text,
      idempotencyKey: `alert-${event.id}`,
    });
  },
});

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

/** A chat webhook: `{ "text": … }`; any 2xx is sent, anything else is retried next pass. */
export const chatChannel = (
  url: string,
  { fetcher = fetch, timeoutMs }: { fetcher?: Fetch; timeoutMs?: SendTimeout } = {},
): AlertChannel => ({
  name: 'chat',
  async send(_event, message) {
    const response = await fetcher(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: message.text }),
      redirect: 'manual',
      signal: AbortSignal.timeout(await sendTimeoutOf(timeoutMs)),
    });
    await response.body?.cancel().catch(() => undefined);
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`chat webhook answered ${response.status}`);
    }
  },
});

export interface AlertChannels {
  channels: AlertChannel[];
  /** Per channel that is off, the settings it lacks (names only, never a value). */
  off: { channel: 'email' | 'chat'; missing: string[] }[];
}

/**
 * The channels the settings make: e-mail with ALERTS_EMAIL_TO, RESEND_API_KEY and a sender
 * (ALERTS_EMAIL_FROM, else EMAIL_FROM); chat with ALERTS_CHAT_WEBHOOK_URL.
 */
export const alertChannelsFromEnv = (
  env: ProcessEnv,
  {
    timeoutMs,
    fetcher,
    resendFetch,
  }: { timeoutMs?: SendTimeout; fetcher?: Fetch; resendFetch?: typeof fetch } = {},
): AlertChannels => {
  const result: AlertChannels = { channels: [], off: [] };
  const mail = {
    ALERTS_EMAIL_TO: setting(env, 'ALERTS_EMAIL_TO'),
    RESEND_API_KEY: setting(env, 'RESEND_API_KEY'),
    ALERTS_EMAIL_FROM: setting(env, 'ALERTS_EMAIL_FROM') ?? setting(env, 'EMAIL_FROM'),
  };
  if (mail.ALERTS_EMAIL_TO && mail.RESEND_API_KEY && mail.ALERTS_EMAIL_FROM) {
    const sender = createResendEmailSender({
      apiKey: mail.RESEND_API_KEY,
      from: mail.ALERTS_EMAIL_FROM,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(resendFetch ? { fetch: resendFetch } : {}),
    });
    result.channels.push(emailChannel(sender, mail.ALERTS_EMAIL_TO));
  } else {
    const missing = Object.entries(mail)
      .filter(([, value]) => !value)
      .map(([name]) => name);
    result.off.push({ channel: 'email', missing });
  }
  const chatUrl = setting(env, 'ALERTS_CHAT_WEBHOOK_URL');
  if (chatUrl) {
    result.channels.push(
      chatChannel(chatUrl, {
        ...(fetcher ? { fetcher } : {}),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      }),
    );
  } else {
    result.off.push({ channel: 'chat', missing: ['ALERTS_CHAT_WEBHOOK_URL'] });
  }
  return result;
};

/** Once at startup, outside local: each channel that is off, with what it lacks. */
export const warnOffChannels = (
  appEnv: string,
  off: AlertChannels['off'],
  warn: (message: string, fields: Record<string, unknown>) => void,
): number => {
  if (appEnv === 'local') return 0;
  for (const { channel, missing } of off) {
    warn(`external alerts by ${channel} are off`, { missing });
  }
  return off.length;
};
