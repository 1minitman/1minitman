import { createFileRoute, redirect } from '@tanstack/react-router';
import { meQuery } from '../lib/session';
import { homePath } from '../shell/access';

// The console's front door: the first page of the navigation this admin may open (A04). The
// root route's guard has already read `GET /me`.
export const Route = createFileRoute('/')({
  beforeLoad: ({ context }) => {
    throw redirect({ to: homePath(context.queryClient.getQueryData(meQuery.queryKey)) });
  },
});
