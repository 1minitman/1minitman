// How many SMS segments a text takes (MOD-11-API-04b; [ADM A25] "SMS with segment count").
// 3GPP TS 23.038: a text whose every character is in the GSM 7-bit default alphabet or its
// extension table is GSM-7 (160 septets in one segment, 153 per segment when split; an extension
// character takes two septets); any other character makes the whole text UCS-2 (70 UTF-16 units
// in one segment, 67 when split).

const GSM_BASIC =
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?' +
  '¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM_EXTENSION = '^{}\\[~]|€\f';

const basic = new Set(GSM_BASIC);
const extension = new Set(GSM_EXTENSION);

export interface SmsSegments {
  encoding: 'gsm7' | 'ucs2';
  segments: number;
}

const count = (units: number, single: number, multi: number) =>
  units === 0 ? 0 : units <= single ? 1 : Math.ceil(units / multi);

/** The encoding and segment count of `text`; an empty text takes no segment. */
export const smsSegments = (text: string): SmsSegments => {
  let septets = 0;
  for (const char of text) {
    if (basic.has(char)) septets += 1;
    else if (extension.has(char)) septets += 2;
    else return { encoding: 'ucs2', segments: count(text.length, 70, 67) };
  }
  return { encoding: 'gsm7', segments: count(septets, 160, 153) };
};
