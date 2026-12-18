import { createFileRoute } from '@tanstack/react-router';
import { ModulePlaceholder } from '../shell/module-placeholder';

// Every module route that is not built yet lands here (admin spec M1: "empty module placeholders").
// Building a module = adding its own route file, which then takes precedence over this one.
export const Route = createFileRoute('/$')({ component: CatchAll });

function CatchAll() {
  const { _splat } = Route.useParams();
  return <ModulePlaceholder path={`/${_splat ?? ''}`} />;
}
