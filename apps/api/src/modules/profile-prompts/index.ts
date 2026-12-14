import type { Database } from '@1minitman/db';
import type { Logger } from '../../platform/logger';
import {
  createAbuseRuleEvaluator,
  postgresAbuseHitRecorder,
  postgresAbuseRuleSource,
} from '../member-identity';
import type { PlatformConfig } from '../platform-config/application/platform-config';
import { createPrompts, type Prompts } from './application/prompts';
import { createPromptStore } from './infrastructure/prompt-store';

export { createPrompts, type Prompts, type PromptsDeps } from './application/prompts';
export { createPromptStore, type PromptStore } from './infrastructure/prompt-store';
export { mountPromptRoutes, type PromptRoutesDeps } from './http/prompt-routes';

/**
 * PM8 prompts (MOD-04-API-03) on the member login: the store, the shared abuse-rule evaluator on
 * `prompt_text`, and the two config keys. `onProfileChanged` is API-01's profile-strength
 * recompute once it lands.
 */
export const createPromptsModule = (deps: {
  database: Database;
  config: PlatformConfig;
  logger: Logger;
  onProfileChanged?: (memberId: string) => Promise<void>;
}): Prompts =>
  createPrompts({
    store: createPromptStore(deps.database),
    abuse: createAbuseRuleEvaluator({
      source: postgresAbuseRuleSource(deps.database),
      hits: postgresAbuseHitRecorder(deps.database),
      logger: deps.logger,
    }),
    undoSeconds: () => deps.config.remoteConfig.getOr('prompts.remove_undo_seconds', 10),
    voiceMaxSeconds: () => deps.config.remoteConfig.getOr('intro.voice_max_seconds', 20),
    ...(deps.onProfileChanged ? { onProfileChanged: deps.onProfileChanged } : {}),
  });
