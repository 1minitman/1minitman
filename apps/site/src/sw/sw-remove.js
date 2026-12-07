// The worker that removes the website's service worker from every device (W38). Deployed in
// place of sw.js by `serviceWorker({ remove: true })` in astro.config.mjs when a released worker
// misbehaves: a browser fetches /sw.js past the worker it has, installs this one, and this one
// deletes everything stored and unregisters itself. It answers no request.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) => Promise.all(names.map((name) => caches.delete(name))))
      .then(() => self.registration.unregister()),
  );
});
