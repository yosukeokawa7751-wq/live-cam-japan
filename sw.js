// ============================================================================
// sw.js ― Service Worker（ネットワーク優先）
// ----------------------------------------------------------------------------
// 方針: 常にネットワークから最新を取得し、オフライン時のみキャッシュを返す。
//       → コード更新が即反映され「古いキャッシュで動く」問題を起こさない。
// 対象: 同一オリジンのGETのみ。YouTube/Windy/地図タイル等の外部は素通し。
// ============================================================================
const CACHE = "lcj-shell-v10";
const SHELL = [
  "./", "./index.html", "./styles.css?v=10",
  "./app.js?v=10", "./config.js?v=10", "./sources.js?v=10", "./cameras.js?v=10", "./geo.js?v=10",
  "./manifest.webmanifest", "./icon.svg",
];

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(SHELL).catch(() => {})).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return; // 外部・非GETは素通し
  // data/（catalog.json等）はキャッシュしない＝古いカタログを二度と配らない（常にネットワーク）
  if (url.pathname.includes("/data/")) {
    e.respondWith(fetch(e.request).catch(() => caches.match(e.request)));
    return;
  }
  // アプリ本体はネットワーク優先＋キャッシュ（失敗時のみキャッシュにフォールバック）
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        // 成功応答のみキャッシュ。404等の失敗応答や、毎回一意キーになるキャッシュバスト付き
        // (config.local.js?cb=Date.now()) は put せず、Cache Storage の際限ない肥大化・404汚染を防ぐ。
        if (res.ok && !url.searchParams.has("cb")) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy)).catch(() => {});
        }
        return res;
      })
      // index.html で代用するのはページを開くときだけ（JSやCSSの代わりにHTMLを返すと画面が壊れる）
      .catch(() => caches.match(e.request).then((r) => r || (e.request.mode === "navigate" ? caches.match("./index.html") : Response.error())))
  );
});
