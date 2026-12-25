// ============================================================================
// cameras.js ― YouTube / Windy の応答を統一カメラオブジェクトに変換する（単一ソース）
// ----------------------------------------------------------------------------
// ブラウザ(sources.js)と CI(tools/build-catalog.mjs)の両方から import して共有する。
// 以前は両ファイルに同じ変換と除外リストを写して持っており、片方だけ直す事故が起きやすかった。
// DOM 非依存の純ロジック。
// ============================================================================
import { regionOf } from "./config.js?v=12";
import { guessRegion, guessCategory, geocodeTitle, prefOf, regionOfEnglishPref } from "./geo.js?v=12";

// ---- 除外（検索が拾うノイズ） ----------------------------------------------
// ・EXCLUDE_CHANNELS: 海外カメラ/機種デモ/店内/地震速報専用 等（正規の地点カメラを持たないチャンネルだけ）。
// ・EXCLUDE_TITLE_RX: ニュース番組の常時配信・報道の中継と録画・国内局が流す海外の映像など。局名では消さない（同じ局の空港/街カメラを残すため）。
//   「会見」だけでは消さない（鳥取県南部町の地名「会見（あいみ）」があるため）。
const EXCLUDE_CHANNELS = new Set([
  // 海外（日本サイトに不要・検索流入）
  "Bristol Parks and Recreation- Maine", "Deerfield Beach Live", "Luxury Island", "Surfline", "Surfers Warehouse",
  "Waves of the World", "The Hale Pau Hana", "Titahi Bay Surf Cam", "afarTV", "Ozolio Live", "911 Surf Report",
  "Amazing Taitung 台東就醬玩", "The Surfers View", "NJ Beach Cams", "Scarborough Beach", "AlohaLiveCam",
  "Venice Vive", "Boston and Maine Live", "Waikiki Aquarium",
  // カメラ機種デモ・総集編巡回・店内/ペット（特定地点でない）
  "Digital Eye Field Lab CTS", "Armchair Traveler", "Earth Now", "もふもふペットCafe", "ウミネコ商店",
  "dakeのハムスター", "笑にゃんこ王国チャンネル", "黃人", "栃木ペットセンター",
  // 音楽の配信（映像は飾り）
  "Harbor Lights Jazz",
  // 鉄道ゲームの画面配信（実在しない路線・駅。実写ではない）
  "おくたま / Train Games",
  // 地震速報専用（カメラではない）
  "株式会社ティーファイブプロジェクト", "JDQ-地震情報",
]);
const EXCLUDE_TITLE_RX = /ニュースまとめ|昼のニュース|24H ?NEWS|NEWS LIVE NOW|Japan News Digest|緊急地震速報|地震速報ライブ|WORLD-JAPAN News|最新ニュース|コミックマーケット|待機列|ニュース(?:LIVE|ライブ|クリップ|24)|気になるニュース|熱帯アマゾン|#ブラジル|^\W*猫カメラ$|【速報】|【リプレイ】|記者会見|大臣会見|\(\d{4}年\d{1,2}月\d{1,2}日\) ?ANN\/テレ朝|茶話会/i;

// ---- 位置 ------------------------------------------------------------------
// 名称から位置と地方を推定する。県名が書いてあれば地方はそれで確定し、座標もその県の中に限る。
export function locateByName(title = "", sub = "") {
  // 地名推定は 名称＋チャンネル名 のみ（説明文は他カメラの一覧を列挙しがちで誤マッチの元）
  const text = `${title} ${sub}`;
  const pref = prefOf(text);
  const guessed = pref ? pref.region : guessRegion(text);
  const geo = geocodeTitle(text, guessed, pref);
  const byPos = geo ? regionOf(geo.lat, geo.lng) : null;
  // 地方は県名→座標→語句の順。東京都の島は「伊豆・小笠原諸島」を優先する。
  const region = pref ? (byPos === "izu" && pref.name === "東京都" ? "izu" : pref.region) : (byPos || guessed);
  return { lat: geo?.lat ?? null, lng: geo?.lng ?? null, approxLocation: !!geo, region };
}

// 住所（都道府県から始まる）と座標から地方を決める。県名が無ければ座標だけで判定。
export function regionByAddress(addr, lat, lng) {
  const pref = prefOf(addr || "");
  const byPos = regionOf(lat, lng);
  if (!pref) return byPos;
  return byPos === "izu" && pref.name === "東京都" ? "izu" : pref.region;
}

// ---- YouTube ---------------------------------------------------------------
// 載せない配信か。取得に失敗したときに前回公開分で補う場合（build-catalog.mjs）も、これを通して除外済みのものが戻らないようにする。
export function isExcludedYoutube(title, channel, region) {
  if (EXCLUDE_CHANNELS.has(channel) || EXCLUDE_TITLE_RX.test(title)) return true;
  // 地域不明かつタイトルに日本語が無い＝海外カメラとみなし除外（ハワイ/米/NZ等のサーフ配信対策）。
  return region == null && !/[぀-ヿ一-鿿ー]/.test(title);
}
// videos.list の1件 → カメラ。いまライブ中でない・除外対象なら null。
export function youtubeToCamera(v) {
  const sn = v?.snippet;
  if (sn?.liveBroadcastContent !== "live") return null; // “動作している(=今ライブ中)”のみ
  const title = sn.title || "(無題)", channel = sn.channelTitle || "";
  const loc = locateByName(title, channel);
  if (isExcludedYoutube(title, channel, loc.region)) return null;
  const viewers = v?.liveStreamingDetails?.concurrentViewers;
  const th = sn.thumbnails || {};
  return {
    id: `yt:${v.id}`,
    source: "youtube",
    title,
    place: channel,
    channelId: sn.channelId || null, // 見つけた配信のチャンネルを次のビルドで調べるため（build-catalog.mjs）
    region: loc.region,
    category: guessCategory(title, channel),
    lat: loc.lat, lng: loc.lng, approxLocation: loc.approxLocation,
    // status.embeddable が false の配信は所有者が埋め込み禁止 → サイト内再生不可（YouTube誘導）
    embeddable: v?.status?.embeddable !== false,
    embedType: "iframe",
    embedUrl: `https://www.youtube.com/embed/${v.id}?autoplay=1&mute=1&playsinline=1`,
    imageUrl: null,
    thumbUrl: th.medium?.url || th.high?.url || th.default?.url || null,
    detailUrl: `https://www.youtube.com/watch?v=${v.id}`,
    status: "live",
    note: viewers ? `ライブ中・視聴 ${Number(viewers).toLocaleString("ja-JP")}人` : "ライブ配信中",
    lastChecked: new Date().toISOString(),
  };
}

// ---- Windy -----------------------------------------------------------------
function windyCategory(cats = []) {
  const ids = cats.map((c) => (typeof c === "string" ? c : c.id || "")).join(" ").toLowerCase();
  if (/(beach|harbor|harbour|sea|coast|island|bay|port)/.test(ids)) return "coast";
  if (/(mountain|ski|lake|forest|nature|volcano)/.test(ids)) return "mountain";
  if (/(traffic|highway|road)/.test(ids)) return "road";
  if (/(city|square|town|landmark|building)/.test(ids)) return "city";
  if (/(weather|sky)/.test(ids)) return "weather";
  if (/(river|dam)/.test(ids)) return "river";
  return "scenery";
}

// Windy の1件 → カメラ。日本以外（矩形に入る済州島など）は null。
export function windyToCamera(w) {
  const loc = w.location || {};
  if (loc.country && loc.country !== "Japan") return null;
  const lat = loc.latitude ?? null, lng = loc.longitude ?? null;
  const player = w.player || {}, imgs = w.images || {};
  const hasLive = !!player.live; // 本物のライブ配信を持つか
  // 「active」申告でも画像が2日以上更新されていないものは実質停止（2026-10に申告active・画像は1週間前のカメラを確認）。
  // 平常時のビルドでは全件が24時間以内の更新だったので、48時間なら正常なカメラは落とさない。
  const stale = w.lastUpdatedOn && Date.now() - new Date(w.lastUpdatedOn).getTime() > 48 * 3600e3;
  const active = (w.status || "").toLowerCase() === "active" && !stale;
  const place = [loc.city, loc.region, loc.country].filter(Boolean).join(", ");
  // 東京都の島は座標で「伊豆・小笠原諸島」になる。それ以外は県名を優先（矩形判定は県境で外れるため）。
  const byPos = regionOf(lat, lng), byPref = regionOfEnglishPref(loc.region);
  const region = byPos === "izu" && (loc.region || "").startsWith("Tokyo") ? "izu" : (byPref || byPos);
  return {
    id: `windy:${w.webcamId}`,
    source: "windy",
    title: w.title || place || `Webcam ${w.webcamId}`,
    place,
    region,
    category: windyCategory(w.categories),
    lat, lng,
    hasLive,
    embedType: "iframe",
    // 埋め込みは player.live を優先、無ければ day（直近24hタイムラプス）。
    embedUrl: player.live || player.day || player.month ||
      (w.webcamId ? `https://webcams.windy.com/webcams/public/embed/player/${w.webcamId}/day` : null),
    imageUrl: imgs.current?.preview || null,
    thumbUrl: imgs.current?.preview || imgs.current?.thumbnail || imgs.daylight?.preview || null,
    detailUrl: w.urls?.detail || (w.webcamId ? `https://www.windy.com/webcams/${w.webcamId}` : null),
    // ライブ配信ありは「稼働中」、それ以外（静止画/タイムラプス型）は「稼働(報告)」扱い。
    status: active ? (hasLive ? "live" : "reported") : "offline",
    // 更新時刻は lastChecked から画面側で「◯分前」と出す（文に焼き込むとCIの時差=UTCのまま表示されていた）
    note: active ? (hasLive ? "Windy: ライブ配信" : "Windy: 稼働中（静止画/タイムラプス）") : "Windy: 停止中",
    lastChecked: w.lastUpdatedOn || null,
  };
}

// ---- 気象庁の火山カメラ ----------------------------------------------------
// 画像名が約2分ごとに変わる。カメラのページ（volcam.php?VC=…）に直近の画像名が並んでいて、いちばん新しいものを使う。
// 例: file_array[0]="../camera/506_8200C990/20261225182800.jpg"（名前は日本時間の撮影時刻）
export function parseVolcamPage(html, pageUrl) {
  const names = [...String(html).matchAll(/file_array\[\d+\]\s*=\s*"([^"]+\/(\d{14})\.jpe?g)"/gi)];
  if (!names.length) return null;
  const [, path, t] = names.reduce((a, b) => (b[2] > a[2] ? b : a));
  const shotAt = new Date(`${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}T${t.slice(8, 10)}:${t.slice(10, 12)}:${t.slice(12, 14)}+09:00`);
  return isNaN(shotAt) ? null : { url: new URL(path, pageUrl).href, shotAt: shotAt.toISOString() };
}
