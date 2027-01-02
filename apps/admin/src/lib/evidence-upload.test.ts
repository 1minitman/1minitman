import { describe, expect, it, vi } from 'vitest';
import {
  EVIDENCE_MAX_BYTES,
  UPLOAD_FAILED,
  evidenceFileProblem,
  evidenceTypeOf,
  putEvidence,
  putHeaders,
  sha256Hex,
} from './evidence-upload';
import { ApiError } from './problem';

// A36's evidence upload (P-1479, TRX-1254): the checks before sending, the hash and the PUT.

describe('evidenceTypeOf', () => {
  it("takes the browser's type when evidence may be one", () => {
    expect(evidenceTypeOf({ type: 'image/png', name: 'a.png' })).toBe('image/png');
    expect(evidenceTypeOf({ type: 'application/pdf', name: 'scan' })).toBe('application/pdf');
  });
  it('refuses another type, whatever the name', () => {
    expect(evidenceTypeOf({ type: 'image/gif', name: 'a.png' })).toBeUndefined();
    expect(evidenceTypeOf({ type: 'text/plain', name: 'a.pdf' })).toBeUndefined();
  });
  it('reads the extension when the browser gives no type (HEIC)', () => {
    expect(evidenceTypeOf({ type: '', name: 'IMG_0001.HEIC' })).toBe('image/heic');
    expect(evidenceTypeOf({ type: '', name: 'id.jpeg' })).toBe('image/jpeg');
    expect(evidenceTypeOf({ type: '', name: 'notes.txt' })).toBeUndefined();
    expect(evidenceTypeOf({ type: '', name: 'heic' })).toBeUndefined();
  });
});

describe('evidenceFileProblem', () => {
  it('names the type first, then an empty or too large file', () => {
    expect(evidenceFileProblem({ type: 'image/gif', name: 'a.gif', size: 0 })).toBe('type');
    expect(evidenceFileProblem({ type: 'image/png', name: 'a.png', size: 0 })).toBe('empty');
    expect(
      evidenceFileProblem({ type: 'image/png', name: 'a.png', size: EVIDENCE_MAX_BYTES + 1 }),
    ).toBe('too_large');
    expect(
      evidenceFileProblem({ type: 'image/png', name: 'a.png', size: EVIDENCE_MAX_BYTES }),
    ).toBeUndefined();
  });
});

describe('sha256Hex', () => {
  it('is the lower-case hex SHA-256', async () => {
    expect(await sha256Hex(new TextEncoder().encode('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});

describe('putHeaders', () => {
  it('drops Content-Length, which the browser sets from the body', () => {
    expect(
      putHeaders({ 'Content-Type': 'image/png', 'Content-Length': '3', 'If-None-Match': '*' }),
    ).toEqual({ 'Content-Type': 'image/png', 'If-None-Match': '*' });
    expect(putHeaders({ 'content-length': '3' })).toEqual({});
  });
});

describe('putEvidence', () => {
  const upload = {
    url: 'https://acct.r2.cloudflarestorage.com/quarantine/x?sig=1',
    headers: { 'Content-Type': 'image/png', 'Content-Length': '3', 'If-None-Match': '*' },
  };
  const file = new Blob(['abc'], { type: 'image/png' });

  it('PUTs the file with the signed headers, no cookies and no referrer', async () => {
    const send = vi.fn(async () => new Response(null, { status: 200 }));
    await putEvidence(upload, file, send);
    expect(send).toHaveBeenCalledWith(upload.url, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png', 'If-None-Match': '*' },
      body: file,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
  });

  it('takes 412 as done: the file is there from an earlier try', async () => {
    await expect(
      putEvidence(upload, file, async () => new Response(null, { status: 412 })),
    ).resolves.toBeUndefined();
  });

  it('fails with upload_failed on another answer or none', async () => {
    const refused = putEvidence(upload, file, async () => new Response(null, { status: 403 }));
    await expect(refused).rejects.toBeInstanceOf(ApiError);
    await expect(refused).rejects.toMatchObject({
      problem: { status: 403, reason: UPLOAD_FAILED },
    });
    await expect(
      putEvidence(upload, file, async () => {
        throw new TypeError('Failed to fetch');
      }),
    ).rejects.toMatchObject({ problem: { status: 0, reason: UPLOAD_FAILED } });
  });
});
