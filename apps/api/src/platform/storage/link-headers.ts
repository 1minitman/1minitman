/**
 * P-1055 (TRX-831; P-1052 low): the answer headers a console link signs in (`response-content-type`
 * and `response-content-disposition`), so the store answers with the type the file was accepted as,
 * whatever type the object was stored with, and the link cannot be changed to ask for another.
 * Pictures, clips and voice open in the page; a PDF is saved, never shown by the browser's viewer;
 * any other type is saved as bytes.
 */
const SHOWN = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
  'video/mp4',
  'video/quicktime',
  'audio/mp4',
  'audio/mpeg',
  'audio/aac',
  'audio/ogg',
  'audio/opus',
]);

export interface LinkHeaders {
  responseContentType: string;
  responseContentDisposition: string;
}

export const linkHeaders = (mimeType: string | null | undefined): LinkHeaders => {
  const type = (mimeType ?? '').trim().toLowerCase();
  if (SHOWN.has(type)) return { responseContentType: type, responseContentDisposition: 'inline' };
  if (type === 'application/pdf') {
    return { responseContentType: type, responseContentDisposition: 'attachment' };
  }
  return {
    responseContentType: 'application/octet-stream',
    responseContentDisposition: 'attachment',
  };
};
