const CACHE_NAME = "efmg-v1";

self.addEventListener("install", (event) => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  clients.claim();
});

self.addEventListener("fetch", () => {
  // De momento no cacheamos nada.
});