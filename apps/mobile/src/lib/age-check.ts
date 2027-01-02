import { AgeCheckSchema } from '@1minitman/contracts';
import { File } from 'expo-file-system';
import { launchCameraAsync, launchImageLibraryAsync } from 'expo-image-picker';
import { useRef, useState } from 'react';
import type { z } from 'zod';
import { api, parseResponse } from './api';
import type { SignedClient } from './auth/security';
import { clientError, isAppError } from './errors';
import { pickMedia, type LaunchPicker } from './media-picker';
import {
  uploadMedia,
  type MediaAssetState,
  type UploadLimits,
  type UploadPorts,
  type UploadState,
} from './media-upload';
import { uploadPorts } from './media-upload-ports';

/**
 * The age check's ID (P-1438; GAP-MOD09-02, rule 19): the member
 * sends a photo of their ID as an `evidence` upload, then `POST /v1/me/age-check` with its id.
 * An ID document is handled as little as the app can (coordinator, 2 Jan 2027): a camera photo is
 * never saved to the library (expo-image-picker does not, and nothing here asks it to); every file
 * this run wrote (the picker's copy and the re-encoded JPEG) is deleted once the upload ends, sent,
 * refused, failed or cancelled; nothing of the image goes into the query cache, the offline store
 * or a log, and no uri or file name is logged.
 */

export type AgeCheck = z.infer<typeof AgeCheckSchema>;

/** While the upload is still processing, the submit is tried again this often, this many times. */
export const SUBMIT_RETRY = { times: 5, waitMs: 2000 };

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const createAgeCheckCalls = (client: SignedClient) => ({
  submit: async (mediaId: string): Promise<AgeCheck> =>
    parseResponse(
      AgeCheckSchema,
      (await client.POST('/v1/me/age-check', { body: { media_id: mediaId } })).data,
    ),
});

export const ageCheckCalls = createAgeCheckCalls(api as unknown as SignedClient);

/** Submits, trying again while the server says the upload is not ready yet (409 `media_not_ready`). */
export const submitWhenReady = async (
  submit: (mediaId: string) => Promise<AgeCheck>,
  mediaId: string,
  retry = SUBMIT_RETRY,
  pause: (ms: number) => Promise<void> = wait,
): Promise<AgeCheck> => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await submit(mediaId);
    } catch (thrown) {
      const notReady = isAppError(thrown) && thrown.reason === 'media_not_ready';
      if (!notReady || attempt >= retry.times) throw thrown;
      await pause(retry.waitMs);
    }
  }
};

/** Deletes a file this run wrote; a file already gone, or one it may not touch, is left be. */
export const deleteFile = (uri: string) => {
  try {
    const file = new File(uri);
    if (file.exists) file.delete();
  } catch {
    // Nothing to log: the uri names the ID's file.
  }
};

export type IdSource = 'camera' | 'library';

export interface IdUploadDeps {
  launch: (source: IdSource) => LaunchPicker;
  upload: typeof uploadMedia;
  ports: UploadPorts;
  submit: (mediaId: string) => Promise<AgeCheck>;
  remove: (uri: string) => void;
  retry: typeof SUBMIT_RETRY;
}

export type IdPhase =
  | UploadState
  | { phase: 'submitting' }
  | { phase: 'sent'; check: AgeCheck }
  | { phase: 'submitFailed'; error: unknown };

/**
 * The ID's upload and submit, one run at a time, with `cancel`. Every file the run wrote is
 * deleted in `finally`, whatever ended it.
 */
export const useIdUpload = (
  limits: () => Promise<UploadLimits | null>,
  onSent: (check: AgeCheck) => void,
  deps?: Partial<IdUploadDeps>,
) => {
  const [state, setState] = useState<IdPhase | null>(null);
  const running = useRef<AbortController | null>(null);
  const launch =
    deps?.launch ??
    ((source: IdSource) => (source === 'camera' ? launchCameraAsync : launchImageLibraryAsync));
  const upload = deps?.upload ?? uploadMedia;
  const ports = deps?.ports ?? uploadPorts;
  const submit = deps?.submit ?? ageCheckCalls.submit;
  const remove = deps?.remove ?? deleteFile;
  const retry = deps?.retry ?? SUBMIT_RETRY;

  const start = async (source: IdSource) => {
    if (running.current) return;
    const run = new AbortController();
    running.current = run;
    const written = new Set<string>();
    const show = (next: IdPhase) => {
      if (!run.signal.aborted) setState(next);
    };
    try {
      const picked = await pickMedia('evidence', launch(source)).catch(() => {
        show({ phase: 'refused', refusal: { reason: 'unreadable' } });
        return null;
      });
      if (!picked) return;
      written.add(picked.uri);
      show({ phase: 'preparing' });
      const known = await limits().catch(() => null);
      if (!known) {
        show({ phase: 'failed', error: clientError('bad_response') });
        return;
      }
      // The re-encoded JPEG is this run's too: its uri is kept to delete it.
      const recording: UploadPorts = {
        ...ports,
        prepare: async (file, resize) => {
          const prepared = await ports.prepare(file, resize);
          written.add(prepared.uri);
          return prepared;
        },
      };
      const last = await upload(picked, known, recording, show, undefined, run.signal);
      if (last.phase !== 'done' || run.signal.aborted) return;
      const asset: MediaAssetState = last.asset;
      show({ phase: 'submitting' });
      try {
        const check = await submitWhenReady(submit, asset.media_id, retry);
        show({ phase: 'sent', check });
        if (!run.signal.aborted) onSent(check);
      } catch (error) {
        show({ phase: 'submitFailed', error });
      }
    } finally {
      for (const uri of written) remove(uri);
      if (running.current === run) running.current = null;
    }
  };

  const cancel = () => {
    running.current?.abort();
    running.current = null;
    setState(null);
  };

  const busy =
    state?.phase === 'preparing' ||
    state?.phase === 'uploading' ||
    state?.phase === 'finishing' ||
    state?.phase === 'submitting';

  return { state, busy, start, cancel, dismiss: () => setState(null) };
};
