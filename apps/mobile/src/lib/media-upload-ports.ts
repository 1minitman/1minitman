import { MediaAssetStateSchema, MediaUploadSchema } from '@1minitman/contracts';
import { CryptoDigestAlgorithm, digest } from 'expo-crypto';
import { api, parseResponse } from './api';
import { clientError } from './errors';
import { createPrepare } from './media-picker';
import type { UploadPorts } from './media-upload';
import { useNetworkStore } from './network';

/**
 * The upload client's ports on the device (MOD-04-MOB-02b, P-0669): the API through the signed
 * member client, the `PUT` through XMLHttpRequest (React Native's `fetch` reports no upload
 * progress), the file's bytes through `fetch(uri)`, the hash through expo-crypto, the connection
 * through the network store. `prepare` re-encodes every photo through the image manipulator
 * (media-picker.ts, P-0668).
 */

type Call = (
  path: string,
  init?: { body?: unknown; params?: { path?: Record<string, string> } },
) => Promise<{ data?: unknown }>;
export interface UploadClient {
  POST: Call;
}

/** The `PUT` to a presigned URL with exactly the signed headers, reporting the bytes sent. */
export type PutRequest = (
  url: string,
  headers: Record<string, string>,
  body: ArrayBuffer,
  onProgress: (sent: number) => void,
  signal?: AbortSignal,
) => Promise<void>;

/**
 * P-1013 (TRX-789) M21: the longest a presigned `PUT` may take before it fails as `timeout` (which
 * may be tried again), so a stalled upload does not stay "uploading" for ever. No shared constant
 * exists; this is the presigned URL's first default life (`media.upload.url_ttl_seconds`, 600 s,
 * migration 0052; 300 s since 0310), long enough for the largest clip on a slow connection. The
 * store checks the URL's time when the PUT starts, so a PUT may run past it.
 */
export const PUT_TIMEOUT_MS = 600_000;

/** A cancel by the member (P-1185): the caller reports nothing more. */
const aborted = () => new Error('aborted');

export const xhrPut: PutRequest = (url, headers, body, onProgress, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(aborted());
      return;
    }
    const request = new XMLHttpRequest();
    request.open('PUT', url);
    request.timeout = PUT_TIMEOUT_MS;
    for (const [name, value] of Object.entries(headers)) {
      // The platform sets the length from the body; the signed value is the same.
      if (name.toLowerCase() !== 'content-length') request.setRequestHeader(name, value);
    }
    request.upload.onprogress = (event) => onProgress(event.loaded);
    request.onload = () =>
      // 412: the URL is create-only (`If-None-Match: *`, P-1053) and the file is stored already, as
      // when an earlier attempt landed but its answer was lost; complete checks it against the hash.
      (request.status >= 200 && request.status < 300) || request.status === 412
        ? resolve()
        : reject(
            clientError(request.status >= 500 ? 'no_connection' : 'bad_response', {
              status: request.status,
            }),
          );
    request.onerror = () => reject(clientError('no_connection'));
    request.ontimeout = () => reject(clientError('timeout'));
    // P-1185 (TRX-959): Cancel stops the transfer; the file is not sent on.
    request.onabort = () => reject(aborted());
    signal?.addEventListener('abort', () => request.abort(), { once: true });
    request.send(body);
  });

export const createUploadPorts = (
  client: UploadClient,
  put: PutRequest = xhrPut,
  prepare: UploadPorts['prepare'] = createPrepare(),
): UploadPorts => ({
  prepare,
  readBytes: async (uri) => (await fetch(uri)).arrayBuffer(),
  sha256: (bytes) => digest(CryptoDigestAlgorithm.SHA256, bytes),
  requestUpload: async (body) =>
    parseResponse(MediaUploadSchema, (await client.POST('/v1/media/upload-url', { body })).data),
  put: (upload, bytes, onProgress, signal) =>
    put(upload.url, upload.headers, bytes, onProgress, signal),
  complete: async (mediaId) =>
    parseResponse(
      MediaAssetStateSchema,
      (await client.POST('/v1/media/{id}/complete', { params: { path: { id: mediaId } } })).data,
    ),
  online: () => useNetworkStore.getState().online !== false,
  waitOnline: (signal) =>
    new Promise<void>((resolve, reject) => {
      // P-1185 (TRX-959): the caller's time limit or the member's cancel lets the listener go.
      const giveUp = () => {
        stop();
        reject(aborted());
      };
      const stop = useNetworkStore.subscribe((state) => {
        if (state.online !== false) {
          stop();
          signal?.removeEventListener('abort', giveUp);
          resolve();
        }
      });
      if (signal?.aborted) {
        giveUp();
        return;
      }
      signal?.addEventListener('abort', giveUp, { once: true });
      // Back between the caller's check and the subscription: no change will come to wake it.
      if (useNetworkStore.getState().online !== false) {
        stop();
        signal?.removeEventListener('abort', giveUp);
        resolve();
      }
    }),
  sleep: (ms, signal) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(aborted());
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', cancel);
        resolve();
      }, ms);
      const cancel = () => {
        clearTimeout(timer);
        reject(aborted());
      };
      signal?.addEventListener('abort', cancel, { once: true });
    }),
  now: () => Date.now(),
});

/** The app's ports, on the signed member client. */
export const uploadPorts = createUploadPorts(api as unknown as UploadClient);
