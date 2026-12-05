/* Update 76.1C.4
   Each worker serves only its verified release snapshot. Keep the cache version and
   the byte digests in sync whenever the HTML, worker, or a listed asset changes. */
const APP_CACHE = 'nba-tracker-shell-v77-0d4c';
const PREVIOUS_SHELLS = ['nba-tracker-shell-v77-0d4a', 'nba-tracker-shell-v77-0d3c', 'nba-tracker-shell-v77-0d3a', 'nba-tracker-shell-v77-0d1', 'nba-tracker-shell-v33-1', 'nba-tracker-shell-v76-1b', 'nba-tracker-shell-v76-1c4', 'nba-tracker-shell-v77-0a', 'nba-tracker-shell-v77-0a1', 'nba-tracker-shell-v77-0b', 'nba-tracker-shell-v77-0c', 'nba-tracker-shell-v77-0ca'];
const SHELL_ASSETS = {
  'index.html': '521f65fa15758b235a729123b713ecd0d356b8447bba51a132f4fb9c6f5a5639',
  'manifest.webmanifest': 'dfb69b7aa5ac76618bce020360a3a90fae7b6b03a12756c51165eaff160047bb',
  'icon.svg': '7e9f601c59e9d6a1461dc24713054dbf948dc841d427bd0ebcb3164c5f784cab',
  'research-center.mjs': '5f4489ba51d876b6a9dfb02976f2405c5262e7bfe4ad2987d82ad97e97aeb240',
  'research-center-report.mjs': 'fc258b7737827b5be823c48c4aeee1cce804280fd217d16e94ed26584b1bbbca',
  'research-center-demo.mjs': '81cbde87aaacf647386a6b55367f7709022837260edd1e3a90be9e9f82d49015',
  'research-history.mjs': '09a69f2c64a9ccbdb31b1d46b98b790768c50fc62683995c39de6fe0513955b4',
  'research-workflow.mjs': '0399640270764da111cd1b0f5e2517acf2886dac56da1e193b62874173e6d6ba',
  'research-candidate-ranking.mjs': 'eb9ca8c140be1a44fca4db5bd3368fa8764ecfa02e29b0d514d7f36e0b3bbe10',
  'historical-evidence-adapter.mjs': '317c2b1f34946853e65317c9a04607e4bf2622f8eb3c377ad63b4de43a4f8f4a',
  'player-statistical-features.mjs': '371eb4ef05ef5e2152207f2db268dd578897f7514e2241dc01dcb5d63904251f',
  'player-projection.mjs': '75e09225f12750bb320f7f4f11f8a46a441aedcf38d9b969f5357462a8b2acba',
  'market-probabilities.mjs': '93d0493ae7fd1286148479d6e386ff9f8a244697369fe1baba0403bd8c4cca70',
  'market-count-distributions.mjs': '54ed1ba842133a1be4afe8d506638d40721dc42ebbe5f5546aa63b310a8e093e',
  'chronological-evaluation.mjs': '2da35a34d5fedf08eea6d0e43d0c25673d1d7be59d8193598ede6e6f86e52fa1',
  'chronological-evaluation-metrics.mjs': '97da67daab5ea2619f6119b7f2ce6abbf902314687e768b3e33cef3f05718532',
  'probability-evaluation.mjs': 'a688d043df9875fb074619f71753a9f1168b7a0c372dcbccc49740b654f7b74a',
  'probability-evaluation-metrics.mjs': 'd36fcbdba1bd5ff44b6ff26a7910c5777f9a69cc83a17d5703553f8619b26ab6',
  'legacy-probability-comparators.mjs': '89cde1901d07e142d7f3d68658a9b53b9805f8ea09103f6bae42e57315147538',
};
const APP_SCOPE = new URL(self.registration.scope);
const JAVASCRIPT_MIME = /^(?:text|application)\/(?:java|ecma)script(?:\s*;|$)/i;
const assetUrl = path => new URL(path, APP_SCOPE).href;

async function verifiedAsset(path) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(assetUrl(path), {
      cache: 'no-store', redirect: 'error', signal: controller.signal
    });
    if (response.status !== 200 || response.type !== 'basic' ||
        (path.endsWith('.mjs') && !JAVASCRIPT_MIME.test(response.headers.get('Content-Type') || ''))) {
      throw new Error('Invalid shell response: ' + path);
    }
    const bytes = await response.clone().arrayBuffer();
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const hex = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
    if (hex !== SHELL_ASSETS[path]) throw new Error('Shell release mismatch: ' + path);
    return response;
  } finally {
    clearTimeout(timer);
  }
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const paths = Object.keys(SHELL_ASSETS);
    // Verify every response before writing the new version. The active cache is separate.
    const responses = await Promise.all(paths.map(verifiedAsset));
    const cache = await caches.open(APP_CACHE);
    try {
      for (const [index, path] of paths.entries()) await cache.put(assetUrl(path), responses[index]);
    } catch (error) {
      await caches.delete(APP_CACHE);
      throw error;
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    await Promise.all(PREVIOUS_SHELLS.map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== APP_SCOPE.origin || !url.pathname.startsWith(APP_SCOPE.pathname)) return;
  const path = url.pathname.slice(APP_SCOPE.pathname.length) || 'index.html';
  if (!Object.hasOwn(SHELL_ASSETS, path)) return;

  event.respondWith((async () => {
    const cache = await caches.open(APP_CACHE);
    const cached = await cache.match(assetUrl(path));
    if (cached) return cached;
    // Storage eviction can be repaired only from the same release bytes.
    try {
      const response = await verifiedAsset(path);
      await cache.put(assetUrl(path), response.clone());
      return response;
    } catch {
      return Response.error();
    }
  })());
});
