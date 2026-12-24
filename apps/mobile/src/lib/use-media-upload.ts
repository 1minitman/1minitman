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
 * Cancelling the picker changes nothing.
 */
export const useMediaUpload = (
  onDone: (asset: MediaAssetState) => void,
  deps?: Partial<MediaUploadDeps>,
) => {
  const queryClient = useQueryClient();
  const [state, setState] = useState<UploadState | null>(null);
  const running = useRef(false);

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
    running.current = true;
    try {
      const picked = await pick(kind).catch(() => {
        setState({ phase: 'refused', refusal: { reason: 'unreadable' } });
        return null;
      });
      if (!picked) return;
      setState({ phase: 'preparing' });
      const known = await limits().catch(() => null);
      if (!known) {
        setState({ phase: 'failed', error: clientError('bad_response') });
        return;
      }
      const last = await upload(picked, known, uploadPorts, setState, upgradePlan);
      if (last.phase === 'done') onDone(last.asset);
    } finally {
      running.current = false;
    }
  };

  const busy =
    state?.phase === 'preparing' || state?.phase === 'uploading' || state?.phase === 'finishing';

  return { state, busy, start, dismiss: () => setState(null) };
};
