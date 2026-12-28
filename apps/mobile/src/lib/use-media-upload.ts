import { ConfigBootstrapSchema } from '@1minitman/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { appInfo } from './app-info';
import { unsignedApi } from './auth/session';
import { useConfigStore } from './config';
import { clientError } from './errors';
import { pickMedia } from './media-picker';
import {
  limitsFromConfig,
  uploadMedia,
  type MediaAssetState,
  type UploadKind,
  type UploadLimits,
  type UploadState,
  type UpgradePlan,
} from './media-upload';
import { uploadPorts } from './media-upload-ports';
import { parseResponse } from './api';

/** The upload limits from the public config; read once, kept for the session. */
export const UPLOAD_LIMITS_KEY = ['config', 'upload-limits'] as const;

export const fetchUploadLimits = async (): Promise<UploadLimits | null> => {
  const answered = await unsignedApi.GET('/v1/config', {
    params: { query: { platform: appInfo.platform ?? 'ios', version: appInfo.version } },
  });
  return limitsFromConfig(parseResponse(ConfigBootstrapSchema, answered.data).config);
};

export interface MediaUploadDeps {
  pick: typeof pickMedia;
  upload: typeof uploadMedia;
  limits: () => Promise<UploadLimits | null>;
}

/**
 * PM1's "add" (P-0668): the library picker, then the upload client, one file at a time. The
 * state is what the screen shows; `onDone` reads the member again so the new slot appears.
 * Cancelling the picker changes nothing. P-1185 (TRX-959): `cancel` stops the upload under way
 * (its wait for the connection or its transfer) and clears the row at once, so another file can
 * be added; nothing the stopped run does later reaches the screen.
 */
export const useMediaUpload = (
  onDone: (asset: MediaAssetState) => void,
  deps?: Partial<MediaUploadDeps>,
) => {
  const queryClient = useQueryClient();
  const [state, setState] = useState<UploadState | null>(null);
  const running = useRef<AbortController | null>(null);

  const pick = deps?.pick ?? pickMedia;
  const upload = deps?.upload ?? uploadMedia;
  // From the config store, which P-0714 keeps fresh (P-0783); a one-off read only before the
  // first config has arrived. Keys missing from the config: null, so the add says it failed.
  const limits =
    deps?.limits ??
    (async () => {
      const config = useConfigStore.getState().config;
      if (config) return limitsFromConfig(config.config);
      return queryClient.fetchQuery({
        queryKey: UPLOAD_LIMITS_KEY,
        queryFn: fetchUploadLimits,
        staleTime: Infinity,
      });
    });

  const start = async (kind: UploadKind, upgradePlan?: UpgradePlan) => {
    if (running.current) return;
    const run = new AbortController();
    running.current = run;
    const show = (next: UploadState) => {
      if (!run.signal.aborted) setState(next);
    };
    try {
      const picked = await pick(kind).catch(() => {
        show({ phase: 'refused', refusal: { reason: 'unreadable' } });
        return null;
      });
      if (!picked) return;
      show({ phase: 'preparing' });
      const known = await limits().catch(() => null);
      if (!known) {
        show({ phase: 'failed', error: clientError('bad_response') });
        return;
      }
      const last = await upload(picked, known, uploadPorts, show, upgradePlan, run.signal);
      if (last.phase === 'done' && !run.signal.aborted) onDone(last.asset);
    } finally {
      if (running.current === run) running.current = null;
    }
  };

  const cancel = () => {
    running.current?.abort();
    running.current = null;
    setState(null);
  };

  const busy =
    state?.phase === 'preparing' || state?.phase === 'uploading' || state?.phase === 'finishing';

  return { state, busy, start, cancel, dismiss: () => setState(null) };
};
