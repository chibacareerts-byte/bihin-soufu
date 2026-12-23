// 圏外でも開けるように画面のファイルを保存しておく。電波があれば新しいものを優先する。
const CACHE = 'soufu-v11';
const FILES = ['./', 'index.html', 'style.css', 'theme.js', 'numbers.woff2', 'core.js', 'app.js', 'manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  // 同じ github.io にある別アプリの保存分は消さない
  e.waitUntil(caches.keys()
    .then(ks => Promise.all(ks.filter(k => k.startsWith('soufu-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  const key = e.request.mode === 'navigate' ? './' : e.request;
  const net = fetch(e.request.url, { cache: 'no-cache' }).then(async r => {
    if (r.ok) await (await caches.open(CACHE)).put(key, r.clone());
    return r;
  });
  e.waitUntil(net.catch(() => {}));
  e.respondWith((async () => {
    const saved = await caches.match(key, { ignoreSearch: true });
    if (!saved) return net;
    const slow = new Promise(res => setTimeout(() => res(saved), 2500));
    return Promise.race([net.catch(() => saved), slow]);
  })());
});
