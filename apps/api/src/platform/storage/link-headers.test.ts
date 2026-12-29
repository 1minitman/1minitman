import { describe, expect, test } from 'bun:test';
import { linkHeaders } from './link-headers';

describe('the answer headers a console link signs in (P-1055)', () => {
  test('pictures, clips and voice open in the page with their exact type', () => {
    expect(linkHeaders('image/jpeg')).toEqual({
      responseContentType: 'image/jpeg',
      responseContentDisposition: 'inline',
    });
    expect(linkHeaders(' Audio/MP4 ')).toEqual({
      responseContentType: 'audio/mp4',
      responseContentDisposition: 'inline',
    });
  });

  test('a PDF is saved, never shown by the browser', () => {
    expect(linkHeaders('application/pdf')).toEqual({
      responseContentType: 'application/pdf',
      responseContentDisposition: 'attachment',
    });
  });

  test('anything else, or no type, is saved as bytes', () => {
    for (const type of ['text/html', 'image/svg+xml', '', null, undefined]) {
      expect(linkHeaders(type)).toEqual({
        responseContentType: 'application/octet-stream',
        responseContentDisposition: 'attachment',
      });
    }
  });
});
