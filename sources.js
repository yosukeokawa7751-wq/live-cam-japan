// ============================================================================
// sources.js  ―  各ソースの取得アダプタ & 生存（稼働）プローブ
// ----------------------------------------------------------------------------
// 統一カメラオブジェクト:
// {
//   id, source: 'youtube'|'windy'|'direct',
//   title, place, region(id|null), category(id),
//   lat, lng,                       // 無ければ null（地図には出ない）
//   embedType: 'iframe'|'image',
//   embedUrl,                       // モーダルで埋め込むURL
//   imageUrl,                       // 直リンク画像（imageタイプ）
//   thumbUrl,                       // 一覧サムネ（無ければ null）
//   detailUrl,                      // 外部で開くURL
//   status: 'live'|'reported'|'unverified'|'checking'|'offline',
//   note,                           // 稼働状況の補足テキスト
//   lastChecked                     // Date | ISO文字列 | null
// }
// ============================================================================

import { regionBoxes } from "./config.js?v=11";
import { guessCategory } from "./geo.js?v=11";
import { youtubeToCamera, windyToCamera, regionByAddress, parseVolcamPage } from "./cameras.js?v=11";

// ---- 生存プローブ（直リンク画像） -----------------------------------------
// CORSの影響を受けない <img> 読み込みで死活確認。読めれば稼働、エラー/timeoutで停止。
export function probeImage(url, timeoutMs = 9000) {
  return new Promise((resolve) => {
    const img = new Image();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      img.onload = img.onerror = null;
      img.src = "";
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    img.onload = () => { clearTimeout(timer); finish(img.naturalWidth > 1); };
    img.onerror = () => { clearTimeout(timer); finish(false); };
    // キャッシュ回避（“今”動いているかを見る）
    const bust = (url.includes("?") ? "&" : "?") + "_lcj=" + Date.now();
    img.src = url + bust;
  });
}

// ============================================================================
// YouTube Live
// ============================================================================
const YT = "https://www.googleapis.com/youtube/v3";

async function ytJson(path, params, key) {
  const usp = new URLSearchParams({ ...params, key });
  const res = await fetch(`${YT}/${path}?${usp.toString()}`);
  if (!res.ok) {
    let reason = `${res.status}`;
    try {
      const j = await res.json();
      reason = j?.error?.errors?.[0]?.reason || j?.error?.message || reason;
    } catch (_) {}
    const err = new Error(`YouTube API ${path}: ${reason}`);
    err.reason = reason;
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// プレイリスト→動画ID（最大2ページ=100件。build-catalog.mjs の PLAYLIST_PAGES と統一）
async function ytPlaylistVideoIds(playlistId, key) {
  const ids = [];
  let pageToken = "";
  for (let page = 0; page < 2; page++) {
    const data = await ytJson("playlistItems", {
      part: "contentDetails",
      maxResults: "50",
      playlistId,
      ...(pageToken ? { pageToken } : {}),
    }, key);
    for (const it of data.items || []) {
      const vid = it?.contentDetails?.videoId;
      if (vid) ids.push(vid);
    }
    pageToken = data.nextPageToken || "";
    if (!pageToken) break;
  }
  return ids;
}

// キーワード検索でライブ配信を探す（eventType=live, 100ユニット/回）
async function ytSearchLiveIds(query, key) {
  const data = await ytJson("search", {
    part: "snippet",
    type: "video",
    eventType: "live",
    regionCode: "JP",
    relevanceLanguage: "ja",
    maxResults: "50",
    q: query,
  }, key);
  return (data.items || []).map((it) => it?.id?.videoId).filter(Boolean);
}

// 動画IDの詳細を取得し、“現在ライブ中”だけ採用
async function ytVideosLive(ids, key) {
  const cams = [];
  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50);
    const data = await ytJson("videos", {
      part: "snippet,status,liveStreamingDetails",
      id: batch.join(","),
    }, key);
    for (const v of data.items || []) {
      const cam = youtubeToCamera(v);
      if (cam) cams.push(cam);
    }
  }
  return cams;
}

// キー不正/リファラ制限など「修復が必要な」403か（クォータ超過は除く）
function isKeyError(e) {
  return e.status === 403 && e.reason && e.reason !== "quotaExceeded" && e.reason !== "rateLimitExceeded";
}

export async function fetchYouTube(settings, onError) {
  const key = (settings.youtubeApiKey || "").trim();
  if (!key) { onError?.("youtube", "APIキー未設定（設定から追加すると全国のYouTubeライブカメラを表示）"); return []; }

  const idSet = new Set();
  let quotaHit = false;

  // プレイリスト（1ユニット/回と安価）
  for (const pid of settings.youtubePlaylists || []) {
    try {
      (await ytPlaylistVideoIds(pid, key)).forEach((id) => idSet.add(id));
    } catch (e) {
      if (isKeyError(e)) { onError?.("youtube", `APIキー/参照元制限エラー（${e.reason}）`); return []; }
      if (e.reason === "quotaExceeded") quotaHit = true;
      console.warn("playlist失敗", pid, e.message);
    }
  }

  // キーワード検索（100ユニット/回）。失敗しても収集済みIDは捨てない。
  if (settings.youtubeSearchEnabled && !quotaHit) {
    for (const q of settings.youtubeSearchQueries || []) {
      try { (await ytSearchLiveIds(q, key)).forEach((id) => idSet.add(id)); }
      catch (e) {
        if (isKeyError(e)) { onError?.("youtube", `APIキー/参照元制限エラー（${e.reason}）`); return []; }
        if (e.reason === "quotaExceeded") { quotaHit = true; break; } // 以降も超過するので中断
        console.warn("search失敗", q, e.message);
      }
    }
  }

  const ids = [...idSet];
  if (!ids.length) {
    onError?.("youtube", quotaHit ? "クォータ超過（翌日0:00 PT回復）" : "ライブ動画IDを取得できませんでした");
    return [];
  }
  try {
    const cams = await ytVideosLive(ids, key); // videos.list は 1ユニット/50件と安価
    if (quotaHit) onError?.("youtube", "一部のみ取得（クォータ超過。翌日0:00 PT回復）");
    return cams;
  } catch (e) {
    onError?.("youtube", e.reason === "quotaExceeded" ? "クォータ超過（翌日0:00 PT回復）" : e.message);
    return [];
  }
}

// ============================================================================
// Windy Webcams API v3
// ============================================================================
const WINDY = "https://api.windy.com/webcams/api/v3/webcams";

// ブラウザから各地方bbox（＋飛び地）を直接叩く（CORSが通れば最新・通らなければcatchで握りつぶす）。
// limitは最大50なのでoffsetでページングし、矩形あたり最大500件まで取得する。
async function windyClientFetch(settings, regions) {
  const key = settings.windyApiKey.trim();
  const byId = new Map();
  for (const r of regions.flatMap(regionBoxes)) {
    for (let offset = 0; offset < 500; offset += 50) {
      const usp = new URLSearchParams({
        bbox: `${r.n},${r.e},${r.s},${r.w}`, // N,E,S,W
        include: "categories,images,location,player,urls",
        limit: "50",
        offset: String(offset),
      });
      const res = await fetch(`${WINDY}?${usp}`, { headers: { "x-windy-api-key": key } });
      if (!res.ok) throw new Error(`Windy ${res.status}`);
      const data = await res.json();
      const list = data.webcams || [];
      for (const w of list) {
        const c = windyToCamera(w);
        if (c && !byId.has(c.id)) byId.set(c.id, c);
      }
      if (list.length < 50) break; // この地方はこれ以上ない
    }
  }
  return [...byId.values()];
}

// build時生成カタログ data/windy.json を読む（フォールバック / 既定の確実な経路）
async function windyFromFile() {
  const res = await fetch("./data/windy.json", { cache: "no-store" });
  if (!res.ok) throw new Error("windy.json なし");
  const data = await res.json();
  const list = Array.isArray(data) ? data : data.webcams || [];
  // ファイルが「生のwindyレスポンス」でも「整形済みcamera」でも受ける
  return list.map((w) => (w.source === "windy" ? w : windyToCamera(w))).filter(Boolean);
}

export async function fetchWindy(settings, regions, onError) {
  const key = (settings.windyApiKey || "").trim();
  const liveOnly = settings.windyLiveOnly !== false; // 既定は false（静止画/タイムラプス型も含め全件表示）。true 指定時のみライブ配信に限定
  const refine = (list) => {
    if (!liveOnly) return list;
    const live = list.filter((c) => c.hasLive);
    if (list.length && !live.length) {
      onError?.("windy", `稼働中 ${list.length}件あるがライブ配信は0件（設定の「ライブ配信のみ」をオフにすると静止画/タイムラプス型も表示）`);
    }
    return live;
  };

  if (key && settings.windyClientFetch) {
    try {
      // 成功すればフィルタ後の結果を採用（0件でもCORS失敗ではないのでフォールバックしない）
      return refine(await windyClientFetch(settings, regions));
    } catch (e) {
      console.warn("Windyクライアントfetch失敗（CORS等）→ windy.jsonへ", e.message);
    }
  }
  try {
    const raw = await windyFromFile();
    if (!raw.length) onError?.("windy", "windy.json が空です（tools/fetch-windy.mjs で生成）");
    return refine(raw);
  } catch (_) {
    if (!key) onError?.("windy", "APIキー未設定 & data/windy.json 無し");
    else onError?.("windy", "ブラウザfetchがCORSで不可。tools/fetch-windy.mjs で data/windy.json を生成してください");
    return [];
  }
}

// ============================================================================
// 公共カメラ（data/cameras.json＝河川＋手動登録、data/public.json＝道路・灯台・火山・国立公園など）
// ============================================================================
export async function fetchDirect(onError) {
  const read = async (file) => {
    const res = await fetch(`./data/${file}`, { cache: "no-store" });
    if (!res.ok) throw new Error(String(res.status));
    const raw = await res.json();
    return raw.cameras || raw || [];
  };
  // 片方が読めなくても、もう片方は表示する
  const files = ["cameras.json", "public.json"];
  const got = await Promise.allSettled(files.map(read));
  const missing = files.filter((_, i) => got[i].status === "rejected");
  if (missing.length) onError?.("direct", `${missing.map((f) => `data/${f}`).join("・")} を読めませんでした`);
  const list = got.flatMap((g) => g.value || []).filter((c) => c && (c.imageUrl || c.embedUrl));
  return list.map((c, i) => {
    const lat = c.lat ?? null, lng = c.lng ?? null;
    const embedType = c.embedType || (c.imageUrl ? "image" : "iframe");
    return {
      id: c.id || `direct:${i}`,
      source: "direct",
      title: c.title || "(無題カメラ)",
      place: c.place || "",
      region: c.region || regionByAddress(c.place, lat, lng), // place は住所（福島県…）。県名があればそれで確定
      category: c.category || guessCategory(c.title, c.place),
      lat, lng,
      approxLocation: !!c.approxLocation,
      embedType,
      embedUrl: c.embedUrl || c.imageUrl,
      imageUrl: c.imageUrl || null,
      thumbUrl: c.thumbUrl || c.imageUrl || null,
      detailUrl: c.detailUrl || c.sourceUrl || null,
      // 画像タイプはプローブで確定。iframeタイプは maintainer が出典確認済みの登録なので
      // 「稼働(報告)」扱いにして既定の「稼働中のみ」フィルタを通す（unverified だと黙って消えるため）。
      // cameras.json で status を明示した場合は尊重（大量ソースはプローブ省略＝"reported"）。
      // 未指定の画像は従来どおり "checking"→クライアントで死活確認。
      status: c.status || (embedType === "image" ? "checking" : "reported"),
      note: [c.note, c.credit && `出典: ${c.credit}`].filter(Boolean).join("／"), // 停止理由など＋出典
      // 川の防災情報は画像の隣に撮影時刻の入った小さなJSONがある（再生画面で「◯分前に撮影」と出すため）
      shotInfoUrl: /^https:\/\/cam\.river\.go\.jp\/.+\.jpg$/.test(c.imageUrl || "") ? c.imageUrl.replace(/\.jpg$/, ".json") : null,
      latestPage: c.latestPage || null, // 画像名が変わり続けるカメラ（火山）の、最新の画像名が載っているページ
      shotAt: c.shotAt || null,         // ビルド時点で分かっている撮影時刻（国立公園など）
      lastChecked: null,
      // 出典・ライセンス表示用
      credit: c.credit || null,
      sourceUrl: c.sourceUrl || c.detailUrl || null,
    };
  });
}

// 火山カメラの最新画像 { url, shotAt } を引く。提供元は約2分ごとの更新で、ページは10分キャッシュされる。
// 同じカメラを続けて開いても取りに行きすぎないよう、結果は2分だけ使い回す。取れなければ null。
const LATEST_TTL_MS = 2 * 60 * 1000;
const _latest = new Map(); // latestPage → { t, p }
export function latestImage(cam) {
  if (!cam.latestPage) return Promise.resolve(null);
  const hit = _latest.get(cam.latestPage);
  if (hit && Date.now() - hit.t < LATEST_TTL_MS) return hit.p;
  const p = fetch(cam.latestPage, { cache: "no-cache" })
    .then((r) => (r.ok ? r.text() : ""))
    .then((html) => parseVolcamPage(html, cam.latestPage))
    .catch(() => null);
  _latest.set(cam.latestPage, { t: Date.now(), p });
  p.then((v) => { if (!v) _latest.delete(cam.latestPage); }); // 失敗は覚えない（次に開いたときに取り直す）
  return p;
}
