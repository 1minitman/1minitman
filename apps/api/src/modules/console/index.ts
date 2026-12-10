export {
  createConsoleRepository,
  type ConsoleRepository,
  type SavedViewInput,
  type SavedViewPatch,
} from './infrastructure/console-repository';
export { mountConsoleRoutes, unwiredConsoleRepository } from './http/routes';
