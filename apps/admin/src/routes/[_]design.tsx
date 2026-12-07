import { createFileRoute } from '@tanstack/react-router';
import { DesignGallery } from '../design/gallery';
import { env } from '../lib/env';
import { NotFound } from '../shell/not-found';

// The component gallery of admin spec A01: a staging and local tool, absent from the
// navigation, and "not found" in any other environment.
export const Route = createFileRoute('/_design')({
  component: () => (env.designGallery ? <DesignGallery /> : <NotFound />),
});
