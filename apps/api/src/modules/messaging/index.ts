// MOD-08 intro, chat and Direct Specs (`/v1`). Each task adds its own block of exports.

// MOD-08-API-03 (P-0446, TRX-247): intro open, presence, timer and the one intro message.
export { introSeconds, messageOpen, openRefusal, sideOf, textLength } from './domain/intro';
export {
  createIntroService,
  INTRO_PRESENCE_SECONDS,
  introPresenceKey,
  redisIntroPresence,
  type IntroMessageView,
  type IntroPresence,
  type IntroService,
  type IntroSessionView,
  type PresenceRedis,
} from './infrastructure/intro-store';
export { mountIntroRoutes, requestLanguage, type IntroRoutesDeps } from './http/intro-routes';
