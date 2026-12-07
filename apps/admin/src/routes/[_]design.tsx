import { createFileRoute } from '@tanstack/react-router';
import { lazy, Suspense } from 'react';
import { NotFound } from '../shell/not-found';

// The component gallery of admin spec A01: a staging and local tool, absent from the
// navigation, and "not found" in any other environment.
//
// The test is written out against import.meta.env so the bundler can settle it at build time:
// a build for any other environment (or one that was not told its environment) drops the
// import below, and with it the gallery's code and sample files. `showsDesignGallery` in
// lib/env.ts states the same rule and is unit-tested; scripts/check-production-bundle.mjs
// checks the built output.
const GALLERY_IN_THIS_BUILD =
  import.meta.env.DEV ||
  import.meta.env.VITE_APP_ENV === 'local' ||
  import.meta.env.VITE_APP_ENV === 'dev' ||
  import.meta.env.VITE_APP_ENV === 'staging';

const DesignGallery = GALLERY_IN_THIS_BUILD
  ? lazy(() => import('../design/gallery').then((module) => ({ default: module.DesignGallery })))
  : undefined;

export const Route = createFileRoute('/_design')({
  component: () =>
    DesignGallery ? (
      <Suspense fallback={null}>
        <DesignGallery />
      </Suspense>
    ) : (
      <NotFound />
    ),
});
