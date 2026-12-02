// The shop was a PWA until December 2026, and every browser that visited it still runs that
// service worker, which answers page loads from its own copy of an old build. This worker replaces
// it and removes itself. It waits until the last tab of the old build is closed (no skipWaiting):
// until then that tab keeps getting its chunks from the old worker's cache.
// Delete this file once no browser can still hold the old worker.
self.addEventListener('activate', (event) => {
  event.waitUntil(
    self.registration
      .unregister()
      .then(() => caches.keys())
      .then((names) => Promise.all(names.map((name) => caches.delete(name)))),
  )
})
