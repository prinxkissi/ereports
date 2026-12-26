/* EasyTrack Reports service worker.
   - Static files: cached for offline use.
   - Report pages (GET): network first. Every good page is saved with its time.
     When the network fails, the saved page is shown with "Shop offline, last updated <time>".
   - Nothing is saved from /login, /logout or /api.  Saved pages are removed on logout. */
const VERSION = 'v3';
const STATIC = 'etr-static-' + VERSION;
const PAGES = 'etr-pages-' + VERSION;
const MAX_PAGES = 60;
const NETWORK_TIMEOUT_MS = 8000;
const SHELL = ['/vendor/bootstrap.min.css', '/vendor/bootstrap-icons.min.css', '/vendor/bootstrap.bundle.min.js', '/vendor/chart.umd.min.js',
  '/vendor/fonts/bootstrap-icons.woff2', '/vendor/fonts/bootstrap-icons.woff', '/css/site.css', '/css/app.css', '/js/search.js', '/js/site.js', '/js/app.js', '/manifest.webmanifest', '/icon.svg'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(STATIC).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (![STATIC, PAGES].includes(k)) await caches.delete(k);
    await self.clients.claim();
  })());
});
self.addEventListener('message', (e) => {
  if (e.data === 'clear-pages') e.waitUntil(caches.delete(PAGES));
});

const isStaticPath = (p) => p.startsWith('/vendor/') || p.startsWith('/css/') || p.startsWith('/js/') || p === '/manifest.webmanifest' || p === '/icon.svg';
const noCachePath = (p) => p === '/login' || p === '/logout' || p.startsWith('/api/');

self.addEventListener('fetch', (e) => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  if (isStaticPath(url.pathname)) { e.respondWith(staticFirst(req)); return; }
  if (noCachePath(url.pathname)) return;
  if (req.mode === 'navigate' || (req.headers.get('accept') || '').includes('text/html')) e.respondWith(pageNetworkFirst(req));
});

async function staticFirst(req) {
  const cache = await caches.open(STATIC);
  const hit = await cache.match(req, { ignoreSearch: true });
  const refresh = fetch(req).then((r) => { if (r.ok) cache.put(req, r.clone()); return r; }).catch(() => null);
  return hit || (await refresh) || new Response('', { status: 504 });
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => { const t = setTimeout(() => reject(new Error('timeout')), ms); promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); }); });
}

async function pageNetworkFirst(req) {
  const cache = await caches.open(PAGES);
  try {
    const res = await withTimeout(fetch(req), NETWORK_TIMEOUT_MS);
    const path = new URL(res.url).pathname;
    const type = res.headers.get('content-type') || '';
    if (res.ok && type.includes('text/html') && !noCachePath(path)) {
      const body = await res.clone().text();
      const headers = new Headers({ 'Content-Type': type, 'x-cached-at': new Date().toISOString() });
      await cache.put(req.url, new Response(body, { status: 200, headers }));
      trim(cache);
    } else if (noCachePath(path)) {
      await cache.delete(req.url);          // session ended: do not keep showing this page
    }
    if (res.status >= 500) throw new Error('server ' + res.status);
    return res;
  } catch (err) {
    const saved = (await cache.match(req.url)) || (await cache.match(new URL('/Reports', location.origin).href));
    if (!saved) {
      return new Response('<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Offline</title><body style="font-family:sans-serif;padding:2rem"><h1>Shop offline</h1><p>No saved report yet. Open a report once while online, then it will be available here.</p></body>',
        { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }
    return banner(saved);
  }
}

async function banner(saved) {
  let html = await saved.text();
  const m = /<meta name="etr-synced" content="([^"]*)"/.exec(html);
  const stamp = fmt((m && m[1]) || saved.headers.get('x-cached-at'));
  const text = stamp ? `Shop offline, last updated ${stamp}` : 'Shop offline';
  const bar = `<!--BANNER--><div class="alert alert-warning mb-3" id="staleBanner" role="status"><i class="bi bi-wifi-off me-2"></i>${text}</div>`;
  html = html.replace(/<!--BANNER-->(<div class="alert alert-warning mb-3" id="staleBanner".*?<\/div>)?/s, bar);
  return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'x-from-cache': '1' } });
}

function fmt(iso) {
  const d = new Date(iso); if (!iso || isNaN(d)) return '';
  const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  let h = d.getUTCHours(); const ap = h >= 12 ? 'pm' : 'am'; h = h % 12 || 12;
  return `${String(d.getUTCDate()).padStart(2, '0')} ${MON[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${h}:${String(d.getUTCMinutes()).padStart(2, '0')} ${ap}`;
}

async function trim(cache) {
  const keys = await cache.keys();
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_PAGES))) await cache.delete(k);
}
