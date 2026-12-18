import { MediaAssetStateSchema, MediaUploadSchema } from '@1minitman/contracts';
import { CryptoDigestAlgorithm, digest } from 'expo-crypto';
import { api, parseResponse } from './api';
import { clientError } from './errors';
import type { PreparedFile, UploadPorts } from './media-upload';
import { useNetworkStore } from './network';

/**
 * The upload client's ports on the device (MOD-04-MOB-02b, P-0669): the API through the signed
 * member client, the `PUT` through XMLHttpRequest (React Native's `fetch` reports no upload
 * progress), the file's bytes through `fetch(uri)`, the hash through expo-crypto, the connection
 * through the network store. `prepare` needs the image manipulator and the picker, which arrive
 * with the native modules (P-0668); until then it refuses, so nothing half-prepared is sent.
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
) => Promise<void>;

export const xhrPut: PutRequest = (url, headers, body, onProgress) =>
  new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('PUT', url);
    for (const [name, value] of Object.entries(headers)) {
      // The platform sets the length from the body; the signed value is the same.
      if (name.toLowerCase() !== 'content-length') request.setRequestHeader(name, value);
    }
    request.upload.onprogress = (event) => onProgress(event.loaded);
    request.onload = () =>
      request.status >= 200 && request.status < 300
        ? resolve()
        : reject(
            clientError(request.status >= 500 ? 'no_connection' : 'bad_response', {
              status: request.status,
            }),
          );
    request.onerror = () => reject(clientError('no_connection'));
    request.ontimeout = () => reject(clientError('timeout'));
    request.send(body);
  });

export const createUploadPorts = (
  client: UploadClient,
  put: PutRequest = xhrPut,
  prepare: UploadPorts['prepare'] = () =>
    Promise.reject<PreparedFile>(new Error('photos and clips are prepared once P-0668 lands')),
): UploadPorts => ({
  prepare,
  readBytes: async (uri) => (await fetch(uri)).arrayBuffer(),
  sha256: (bytes) => digest(CryptoDigestAlgorithm.SHA256, bytes),
  requestUpload: async (body) =>
    parseResponse(MediaUploadSchema, (await client.POST('/v1/media/upload-url', { body })).data),
  put: (upload, bytes, onProgress) => put(upload.url, upload.headers, bytes, onProgress),
  complete: async (mediaId) =>
    parseResponse(
      MediaAssetStateSchema,
      (await client.POST('/v1/media/{id}/complete', { params: { path: { id: mediaId } } })).data,
    ),
  online: () => useNetworkStore.getState().online !== false,
  waitOnline: () =>
    new Promise<void>((resolve) => {
      const stop = useNetworkStore.subscribe((state) => {
        if (state.online !== false) {
          stop();
          resolve();
        }
      });
      // Back between the caller's check and the subscription: no change will come to wake it.
      if (useNetworkStore.getState().online !== false) {
        stop();
        resolve();
      }
    }),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
});

/** The app's ports, on the signed member client. */
export const uploadPorts = createUploadPorts(api as unknown as UploadClient);
