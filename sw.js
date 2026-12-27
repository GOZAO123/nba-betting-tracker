/* Update 134 (Hockey cards: highlight in the pick's layout, bands stacked). Update 133 (Hockey cards: model's pick marked). Update 132 (Hockey: model's best-value pick every game). Update 131 (Bottom bar: three equal buttons). Update 130 (Today: track record). Update 129 (Today: live now and system health). Update 128 (Live player stats on NBA highlights). Update 127 (Board notes folded). Update 126 (App by sport: Today · NBA · Hockey; folded explanations). Update 125 (Push notifications: Web Push key). Update 124 (Push notifications). Update 123 (Today overview). Update 122 (Hockey closing prices and price lines on cards). Update 121 (NHL full team names). Update 120 (Late-matched hockey prices for information). Update 119 (Draws per day on the hockey board). Update 118 (Betano total-goal prices inside the bars). Update 117 (Hockey favourite benchmarks). Update 116 (Hockey results day dropdown). Update 115 (Hockey chances inside the bar). Update 114 (European model v3 note). Update 113 (Closing-price note: Betano's hockey margin). Update 112 (Hockey value at Betano's closing price). Update 111 (European model v2 note). Update 110 (European totals model note). Update 109 (European backtest in the hockey notice). Update 108 (Hockey games grouped by league). Update 107 (Hockey logos without a background). Update 106 (Hockey team logos). Update 98 (Results: NBA props and Hockey sub-tabs). Update 97 (Betano prices in the Hockey tab). Update 96 (Czech Extraliga). Update 95 (NHL model v1 note). Update 94 (Hockey tab). Update 93 (NBA-49: Results for one night or all time). Update 92 (Results: "Early" board instead of "Morning", Early on the left). Update 91 (NBA-46: the day's real bookmaker on the Board). Update 89 (Results tiles: trend lines). Update 88 (NBA Games redesign). Update 87 (Shell: Mobile view default on phones, slim header). Update 86 (Results redesign). Update 85 (Board redesign: sportsbook dark). Update 84 (Results: stacking section). Update 83 (Results tab). Update 82 (NBA-28: unused styles removed). Update 81 (chance for our side). Update 80 (Board highlights redesign). Update 79 (NBA-33: Board and NBA Games only). Update 78 (Board days and results). Previously 77, 76.1C.4
   Each worker serves only its verified release snapshot. Keep the cache version and
   the byte digests in sync whenever the HTML, worker, or a listed asset changes. */
const APP_CACHE = 'nba-tracker-shell-v154-awaiting-result';
const PREVIOUS_SHELLS = ['nba-tracker-shell-v33-1', 'nba-tracker-shell-v76-1b', 'nba-tracker-shell-v76-1c4', 'nba-tracker-shell-v77-board', 'nba-tracker-shell-v78-board-days', 'nba-tracker-shell-v79-slim', 'nba-tracker-shell-v80-board-cards', 'nba-tracker-shell-v81-side-chance', 'nba-tracker-shell-v82-lean-css', 'nba-tracker-shell-v83-results', 'nba-tracker-shell-v84-stacking', 'nba-tracker-shell-v85-board-dark', 'nba-tracker-shell-v86-results-dark', 'nba-tracker-shell-v87-shell-dark', 'nba-tracker-shell-v88-games-dark', 'nba-tracker-shell-v89-sparklines', 'nba-tracker-shell-v90-minutes', 'nba-tracker-shell-v91-bookmaker', 'nba-tracker-shell-v92-early-board', 'nba-tracker-shell-v93-results-day', 'nba-tracker-shell-v94-hockey', 'nba-tracker-shell-v95-hockey-nhl-v1', 'nba-tracker-shell-v96-hockey-cz', 'nba-tracker-shell-v97-hockey-betano', 'nba-tracker-shell-v105-hockey-design', 'nba-tracker-shell-v106-hockey-logos', 'nba-tracker-shell-v107-logos-clear', 'nba-tracker-shell-v108-hockey-leagues', 'nba-tracker-shell-v109-eu-backtest', 'nba-tracker-shell-v110-eu-totals', 'nba-tracker-shell-v111-eu-v2', 'nba-tracker-shell-v112-hockey-clv', 'nba-tracker-shell-v113-clv-note', 'nba-tracker-shell-v114-eu-v3', 'nba-tracker-shell-v115-tug-percent', 'nba-tracker-shell-v116-hockey-res-day', 'nba-tracker-shell-v117-hockey-favourites', 'nba-tracker-shell-v118-hockey-totals-prices', 'nba-tracker-shell-v119-hockey-draws', 'nba-tracker-shell-v120-hockey-late-prices', 'nba-tracker-shell-v121-nhl-names', 'nba-tracker-shell-v122-hockey-closing-cards', 'nba-tracker-shell-v123-today-overview', 'nba-tracker-shell-v124-push', 'nba-tracker-shell-v125-push-key', 'nba-tracker-shell-v126-by-sport', 'nba-tracker-shell-v127-board-notes', 'nba-tracker-shell-v128-live-stats', 'nba-tracker-shell-v129-today-live-health', 'nba-tracker-shell-v130-today-record', 'nba-tracker-shell-v131-tabs-centered', 'nba-tracker-shell-v132-best-pick', 'nba-tracker-shell-v133-pick-marker', 'nba-tracker-shell-v134-hl-layout', 'nba-tracker-shell-v135-result-blue', 'nba-tracker-shell-v136-roi-labels', 'nba-tracker-shell-v137-roi-colours', 'nba-tracker-shell-v138-roi-breakdowns', 'nba-tracker-shell-v139-stack-align', 'nba-tracker-shell-v140-chart-legends', 'nba-tracker-shell-v141-swiss', 'nba-tracker-shell-v142-minutes-warning', 'nba-tracker-shell-v143-hockey-scores', 'nba-tracker-shell-v144-league-flags', 'nba-tracker-shell-v145-two-picks', 'nba-tracker-shell-v146-best-of-two', 'nba-tracker-shell-v147-profit-chart', 'nba-tracker-shell-v148-tonight-games', 'nba-tracker-shell-v149-card-c4', 'nba-tracker-shell-v150-chart-ranking', 'nba-tracker-shell-v151-value10', 'nba-tracker-shell-v152-research-only', 'nba-tracker-shell-v153-pick-ranks'];
const SHELL_ASSETS = {
  'index.html': 'b3dc755084451b7463209de356283343ecf53ea418125b7253ce5791dc672b74',
  'manifest.webmanifest': 'dfb69b7aa5ac76618bce020360a3a90fae7b6b03a12756c51165eaff160047bb',
  'icon.svg': '7e9f601c59e9d6a1461dc24713054dbf948dc841d427bd0ebcb3164c5f784cab',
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

// Push notifications (owner, 20 Dec 2026): Firebase Cloud Messaging delivers a data message
// ({ data: { title, body, tag, url } }); show it, and open the app when it is tapped.
self.addEventListener('push', event => {
  let payload = {};
  try { payload = event.data ? event.data.json() : {}; } catch { payload = {}; }
  const d = payload.data || payload.notification || {};
  const title = typeof d.title === 'string' && d.title ? d.title.slice(0, 120) : 'NBA Betting Tracker';
  const tag = typeof d.tag === 'string' ? d.tag.slice(0, 60) : 'tracker';
  // Tapping opens the sport's board (21 Dec); the page path is fixed here, never taken from the message.
  const page = tag.startsWith('hockey') ? '#hockey/board' : tag.startsWith('nba') ? '#nba/board' : '';
  const body = typeof d.body === 'string' ? d.body.slice(0, 300) : '';
  event.waitUntil(self.registration.showNotification(title, {
    body, tag, icon: assetUrl('icon.svg'), badge: assetUrl('icon.svg'),
    data: { page }
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const base = assetUrl('./');
  const page = ['#hockey/board', '#nba/board'].includes(event.notification.data?.page) ? event.notification.data.page : '';
  const url = base + page;
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = all.find(c => c.url.startsWith(base));
    if (open) { const c = page && 'navigate' in open ? await open.navigate(url).catch(() => open) : open; return (c || open).focus(); }
    return self.clients.openWindow(url);
  })());
});
