// 앱 껍데기만 캐시한다. GitHub API 응답(개인 데이터)은 절대 캐시하지 않는다.
const V = 'ma-v36';
const SHARE = 'ma-share';   // 공유 메뉴로 받은 사진을 앱이 가져갈 때까지 잠시 보관
const SHELL = ['./', 'index.html', 'app.js', 'style.css', 'chat.html', 'chat.css', 'chat.js', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(V).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== V && k !== SHARE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;

  // 안드로이드 공유 메뉴 -> "나만의 비서" (사진/텍스트 받기)
  if (e.request.method === 'POST' && url.pathname.endsWith('/share-target')) {
    e.respondWith((async () => {
      try {
        const fd = await e.request.formData();
        const cache = await caches.open(SHARE);
        for (const k of await cache.keys()) await cache.delete(k);
        let n = 0;
        for (const f of fd.getAll('images')) {
          if (f && f.type && f.type.startsWith('image/') && n < 4) {
            await cache.put(new Request(self.registration.scope + '__shared/' + n++), new Response(f, { headers: { 'Content-Type': f.type } }));
          }
        }
        const text = [fd.get('title'), fd.get('text')].filter(Boolean).join('\n');
        if (text) await cache.put(new Request(self.registration.scope + '__shared_text'), new Response(text));
      } catch (err) { /* 실패해도 앱은 연다 */ }
      return Response.redirect(self.registration.scope + '?shared=1', 303);
    })());
    return;
  }

  if (e.request.method !== 'GET') return;
  // 네트워크 우선, 실패(오프라인) 시 캐시
  e.respondWith(
    fetch(e.request).then((res) => {
      const copy = res.clone();
      caches.open(V).then((c) => c.put(e.request, copy));
      return res;
    }).catch(() => caches.match(e.request).then((r) => r || caches.match('index.html')))
  );
});
