import { createFileRoute, redirect } from '@tanstack/react-router';

// Admin spec A24 `/engagement/catalogues` (MOD-02-ADM-03a): opens the first catalogue, Prompts,
// as board A24d does.
export const Route = createFileRoute('/engagement/catalogues/')({
  beforeLoad: () => {
    throw redirect({
      to: '/engagement/catalogues/$kind',
      params: { kind: 'prompts' },
      replace: true,
    });
  },
});
