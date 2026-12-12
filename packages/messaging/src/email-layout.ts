// The shared e-mail layout of board NT3 (MOD-11-WRK-followup-email-layouts, P-0339; the owner
// chose hand-written table HTML, no MJML, 11 Dec 2026). One layout for every template: a dark
// header with the logo, the heading, paragraphs, optional key and value rows, one button, a note,
// and a footer with the reason for the e-mail, the safety line and the business's legal line.
//
// Pure: every piece comes in already rendered or read from config; nothing here is copy. A piece
// that is not supplied is left out, never invented: the button without a label or an https link,
// the logo without its hosted URL (then the name in text), the legal line without all three of
// its values (GAP-MOD11-70), the reason line until its copy exists (GAP-MOD11-05). Every value is
// HTML-escaped. Colours, font and radius are the brand tokens; e-mail clients need them inline.
import { fontFamily, palette, radius, themes } from '@1minitman/tokens';

export interface EmailLegal {
  /** The business's legal name (`email.footer.legal_name`). */
  name: string;
  /** Its registration, as it is to read (`email.footer.registration`). */
  registration: string;
  /** Its postal address (`email.footer.address`). */
  address: string;
}

export interface EmailLayoutInput {
  /** The document language, such as `en` or `fr`. */
  lang: string;
  /** The subject, as the document title. */
  subject: string;
  heading: string;
  /** Paragraphs of the body; line breaks inside one are kept. */
  paragraphs: readonly string[];
  /** Key and value rows, as a receipt's (board N14). */
  rows?: readonly (readonly [string, string])[];
  /** The one button. `urgent` is the error colour (boards N15, N18). */
  cta?: { label: string; url: string; tone?: 'default' | 'urgent' };
  note?: string;
  /** Why the member got the e-mail (GAP-MOD11-05: no copy yet for most templates). */
  reasonLine?: string;
  /** "1minitman never asks for your password …" (`email.safety_line`). */
  safetyLine?: string;
  legal?: Partial<EmailLegal>;
  /** The hosted logo (`email.logo_url`); the name in text without it. */
  logoUrl?: string;
}

const light = themes.light;
const FONT = fontFamily.sans.map((name) => (name.includes(' ') ? `'${name}'` : name)).join(', ');

/** Text as HTML: the five characters that can end an attribute or open markup. */
export const escapeHtml = (text: string): string =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

/** An https URL as text for an attribute, or null: no other scheme goes into a link or image. */
const httpsUrl = (url: string | undefined): string | null => {
  if (!url) return null;
  try {
    return new URL(url).protocol === 'https:' ? escapeHtml(url) : null;
  } catch {
    return null;
  }
};

const text = (value: string) => escapeHtml(value).replaceAll('\n', '<br>');

const complete = (legal: Partial<EmailLegal> | undefined): EmailLegal | null =>
  legal?.name?.trim() && legal.registration?.trim() && legal.address?.trim()
    ? { name: legal.name, registration: legal.registration, address: legal.address }
    : null;

/** The NT3 layout as one HTML document. */
export const renderEmailLayout = (input: EmailLayoutInput): string => {
  const logoUrl = httpsUrl(input.logoUrl);
  const logo = logoUrl
    ? `<img src="${logoUrl}" alt="1minitman" width="155" height="26" style="display:block;width:155px;height:26px;border:0">`
    : `<span style="font-size:20px;font-weight:800;color:${light['inverse-fg']}">1minitman</span>`;
  const paragraphs = input.paragraphs
    .map(
      (paragraph, index) =>
        `<p style="margin:${index === 0 ? 10 : 12}px 0 0;font-size:16px;line-height:23px;font-weight:500;color:${light['fg-2']}">${text(paragraph)}</p>`,
    )
    .join('');
  const rows =
    input.rows && input.rows.length > 0
      ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:16px;background:${light.surface};border-radius:${radius.sm}px">${input.rows
          .map(
            ([key, value], index) =>
              `<tr><td style="padding:8px 14px;${index ? `border-top:1px solid ${light.border};` : ''}font-size:14px;font-weight:600;color:${light['fg-2']}">${text(key)}</td><td align="right" style="padding:8px 14px;${index ? `border-top:1px solid ${light.border};` : ''}font-size:14px;font-weight:800;color:${light.fg}">${text(value)}</td></tr>`,
          )
          .join('')}</table>`
      : '';
  const ctaUrl = httpsUrl(input.cta?.url);
  const ctaBg = input.cta?.tone === 'urgent' ? light.error : palette.ink;
  const cta =
    input.cta?.label && ctaUrl
      ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin-top:20px"><tr><td style="background:${ctaBg};border-radius:${radius.sm}px"><a href="${ctaUrl}" style="display:inline-block;padding:14px 22px;font-size:16px;line-height:20px;font-weight:800;color:${palette.paper};text-decoration:none">${text(input.cta.label)}</a></td></tr></table>`
      : '';
  const note = input.note
    ? `<p style="margin:16px 0 0;font-size:14px;line-height:19px;font-weight:500;color:${light['fg-3']}">${text(input.note)}</p>`
    : '';
  const footerText = [input.reasonLine, input.safetyLine].filter(Boolean).join(' ');
  const footer = footerText
    ? `<p style="margin:0;font-size:12px;line-height:16px;font-weight:500;color:${light['fg-3']}">${text(footerText)}</p>`
    : '';
  const legal = complete(input.legal);
  const legalLine = legal
    ? `<p style="margin:8px 0 0;font-size:12px;line-height:16px;font-weight:700;color:${light['fg-2']}"><span style="text-transform:uppercase">${text(legal.name)}</span> · ${text(legal.registration)}<br><span style="font-weight:500;color:${light['fg-3']}">${text(legal.address)}</span></p>`
    : '';
  const rule =
    footer || legalLine
      ? `<hr style="margin:24px 0 16px;border:0;border-top:1px solid ${light.border}">`
      : '';
  return [
    '<!doctype html>',
    `<html lang="${escapeHtml(input.lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(input.subject)}</title></head>`,
    `<body style="margin:0;padding:0;background:${light.surface}">`,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${light.surface}"><tr><td align="center" style="padding:16px">`,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;background:${palette.paper};border-radius:${radius.sm}px;font-family:${FONT};color:${light.fg}">`,
    `<tr><td style="height:64px;padding:0 20px;background:${palette.ink}">${logo}</td></tr>`,
    `<tr><td style="padding:24px 20px">`,
    `<h1 style="margin:0;font-size:24px;line-height:30px;font-weight:800;letter-spacing:-0.02em;color:${light.fg}">${text(input.heading)}</h1>`,
    paragraphs,
    rows,
    cta,
    note,
    rule,
    footer,
    legalLine,
    '</td></tr></table>',
    '</td></tr></table>',
    '</body></html>',
  ]
    .filter((part) => part !== '')
    .join('\n');
};
