/* GreenWave V2V offline shell. Signed mesh frames never enter this cache. */
const CACHE = 'greenwave-shell-v6';
const SCOPE = self.registration.scope;
const local = (path = '') => new URL(path, SCOPE).toString();
const SHELL = [
  local(''),
  local('index.html'),
  local('manifest.webmanifest'),
  local('icon.svg'),
  local('icon-192.png'),
  local('icon-512.png'),
  local('icon-512-maskable.png'),
  local('apple-touch-icon.png'),
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await Promise.all(SHELL.map((url) => cache.add(url).catch(() => undefined)));
      const assets = new Set();
      try {
        // Use the build manifest so lazy chunks (MapLibre, Yjs, Trystero) are available
        // for an offline reload from any deployment sub-path.
        const response = await fetch(local('greenwave-manifest.json'), { cache: 'reload' });
        if (response.ok) {
          const manifest = await response.json();
          const visited = new Set();
          const visit = (key) => {
            if (!key || visited.has(key)) return;
            visited.add(key);
            const entry = manifest[key];
            if (!entry) return;
            if (entry.file) assets.add(new URL(entry.file, SCOPE).toString());
            for (const css of entry.css ?? []) assets.add(new URL(css, SCOPE).toString());
            for (const imported of [...(entry.imports ?? []), ...(entry.dynamicImports ?? [])]) {
              visit(imported);
            }
          };
          for (const key of Object.keys(manifest)) visit(key);
        }
      } catch {
        /* HTML fallback below. */
      }
      try {
        const indexUrl = local('index.html');
        const response = await fetch(indexUrl, { cache: 'reload' });
        const html = await response.text();
        for (const match of html.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)) {
          assets.add(new URL(match[1], indexUrl).toString());
        }
      } catch {
        /* Asset caching will still happen at runtime. */
      }
      await Promise.all([...assets].map((asset) => cache.add(asset).catch(() => undefined)));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/src/') || url.pathname.includes('hot-update')) return;
  const isNavigation = request.mode === 'navigate';
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      let cached = await cache.match(request, { ignoreSearch: isNavigation, ignoreVary: true });
      if (!cached && isNavigation) {
        cached =
          (await cache.match(local('index.html'), { ignoreVary: true })) ??
          (await cache.match(local(''), { ignoreVary: true }));
      }
      if (cached) {
        event.waitUntil(
          fetch(request)
            .then((response) => {
              if (response.ok) cache.put(request, response.clone());
            })
            .catch(() => undefined),
        );
        return cached;
      }
      try {
        const response = await fetch(request);
        if (response.ok) await cache.put(request, response.clone());
        return response;
      } catch {
        if (isNavigation) {
          const fallback =
            (await cache.match(local('index.html'), { ignoreVary: true })) ??
            (await cache.match(local(''), { ignoreVary: true }));
          if (fallback) return fallback;
        }
        return new Response('GreenWave offline · resource not cached', {
          status: 503,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        });
      }
    })(),
  );
});
