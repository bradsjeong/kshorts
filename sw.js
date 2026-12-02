// KICET 포스터 숏츠 — 오프라인 재생용 서비스 워커
// 한 번 접속하면 페이지·목록·모든 영상/포스터를 저장해 두고, 인터넷이 끊겨도 저장본으로 재생한다.
const SHELL = "kshorts-shell-v1";   // index.html, manifest.js (온라인이면 항상 새로 받아 갱신)
const MEDIA = "kshorts-media-v1";   // 영상(mp4)과 포스터(jpg)
const SHELL_URLS = ["./", "./manifest.js"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(SHELL_URLS)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== SHELL && k !== MEDIA) await caches.delete(k);
    await self.clients.claim();
  })());
});

const abs = u => new URL(u, self.registration.scope).href;
const isShell = url => {
  const p = new URL(url).pathname;
  return p.endsWith("/") || p.endsWith("/index.html") || p.endsWith("/manifest.js");
};

// 영상 한 편을 통째로(Range 없이) 받아 저장한다. 같은 주소를 동시에 두 번 받지 않는다.
const pending = new Map();
function saveFull(url) {
  if (pending.has(url)) return pending.get(url);
  const job = (async () => {
    const cache = await caches.open(MEDIA);
    if (await cache.match(url)) return "hit";
    const res = await fetch(url, { cache: "reload" });
    if (!res.ok || res.status !== 200) throw new Error(res.status + " " + url);
    await cache.put(url, res);
    return "new";
  })().finally(() => pending.delete(url));
  pending.set(url, job);
  return job;
}

// 저장된 전체 파일에서 요청한 바이트 구간만 잘라 206으로 돌려준다(iOS Safari 등 영상 재생에 필요).
async function rangeFrom(cached, rangeHeader) {
  const blob = await cached.blob();
  const size = blob.size;
  const m = /bytes=(\d*)-(\d*)/.exec(rangeHeader || "");
  let start = 0, end = size - 1;
  if (m) {
    if (m[1] === "" && m[2] !== "") { start = Math.max(0, size - +m[2]); }
    else { start = +m[1] || 0; if (m[2] !== "") end = Math.min(+m[2], size - 1); }
  }
  if (start >= size) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  return new Response(blob.slice(start, end + 1), {
    status: 206,
    headers: {
      "Content-Type": cached.headers.get("Content-Type") || "video/mp4",
      "Content-Range": `bytes ${start}-${end}/${size}`,
      "Content-Length": String(end - start + 1),
      "Accept-Ranges": "bytes",
    },
  });
}

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET" || new URL(req.url).origin !== self.location.origin) return;

  // 페이지와 영상 목록: 온라인이면 최신본을 받아 저장, 오프라인이면 저장본 사용
  if (req.mode === "navigate" || isShell(req.url)) {
    e.respondWith((async () => {
      const cache = await caches.open(SHELL);
      const key = req.mode === "navigate" ? "./" : "./manifest.js";
      try {
        const res = await fetch(req.url, { cache: "no-store" });
        if (res.ok) await cache.put(key, res.clone());
        return res;
      } catch (_) {
        return (await cache.match(key)) || Response.error();
      }
    })());
    return;
  }

  // 영상·이미지: 저장본 우선, 없으면 네트워크에서 받으면서 저장
  e.respondWith((async () => {
    const cache = await caches.open(MEDIA);
    const range = req.headers.get("range");
    const cached = await cache.match(req.url);
    if (cached) return range ? rangeFrom(cached, range) : cached;
    if (range) {
      saveFull(req.url).catch(() => {});           // 재생은 바로 시작하고, 뒤에서 전체 파일 저장
      return fetch(req);
    }
    const res = await fetch(req);
    if (res.ok && res.status === 200) cache.put(req.url, res.clone()).catch(() => {});
    return res;
  })());
});

// 페이지가 영상 목록을 보내면 아직 없는 영상/포스터를 모두 내려받고, 목록에서 빠진 옛 파일은 지운다.
self.addEventListener("message", e => {
  const d = e.data || {};
  if (d.type !== "precache" || !Array.isArray(d.urls)) return;
  const client = e.source;
  e.waitUntil((async () => {
    const urls = [...new Set(d.urls.map(abs))];
    const cache = await caches.open(MEDIA);
    for (const k of await cache.keys()) if (!urls.includes(k.url)) await cache.delete(k);
    let done = 0, failed = 0, fresh = 0;
    for (const u of urls) {
      try { if ((await saveFull(u)) === "new") fresh++; done++; } catch (_) { failed++; }
      if (fresh) client && client.postMessage({ type: "precache-progress", done, failed, fresh, total: urls.length });
    }
    client && client.postMessage({ type: "precache-done", done, failed, fresh, total: urls.length });
  })());
});
