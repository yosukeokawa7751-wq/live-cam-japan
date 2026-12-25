#!/usr/bin/env node
// ============================================================================
// build-catalog.mjs ― 公開用カメラ一覧（静的JSON）をビルド時に生成する
// ----------------------------------------------------------------------------
// CI（GitHub Actions）で APIキー(Secret) を使い、YouTube/Windy のカメラを取得して
// data/catalog.json を出力する。公開サイトの訪問者はこのJSONを読むだけ＝
// クライアントにキーを置かない／訪問者ごとのAPI消費ゼロ。
//
//   YOUTUBE_API_KEY=xxx WINDY_API_KEY=yyy node tools/build-catalog.mjs
//
// クォータ安全設計（無料枠は1日1万ユニット。使った量は毎回ログに出す）:
//   検索 16回×100＝1,600 ＋ 再生リスト 571件×1ページ ＋ videos.list（候補50件ごとに1）≈ 2,700〜3,300ユニット/回・1日3回。
//   ・再生リストの2ページ目を見るのは1日1回だけ。見つけた配信は次から「前回公開分」として毎回確認するので、見失わない。
//   ・検索語は80語を16語ずつ順に回す（約2日で一巡）。同じ費用のまま、新しい配信が見つかる範囲が広がる。
//   ・検索で見つかった配信のチャンネルも、次のビルドから新着1ページ分を調べる（1回100チャンネルまで・順番）。
//   超過したときは、確認できなかった分を公開中のカタログで補う。
// 一時障害(YouTube側5xx/backendError・通信タイムアウト)は再試行し、それでも駄目な分だけ飛ばす（ビルド全体は落とさない）。
// Node 18+（グローバル fetch）。
// ============================================================================
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { REGIONS, regionBoxes, regionOf, DEFAULT_PLAYLISTS } from "../config.js";
import { guessCategory } from "../geo.js";
import { youtubeToCamera, windyToCamera, locateByName, isExcludedYoutube } from "../cameras.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT = join(__dirname, "..", "data", "catalog.json");

const YT_KEY = process.env.YOUTUBE_API_KEY || "";
const WINDY_KEY = process.env.WINDY_API_KEY || "";

// --- ビルド設定（クォータに合わせて調整可） ---
// 再生リストは config.js の DEFAULT_PLAYLISTS を単一ソースとして共有（クライアントと一致）。
// 564件＝全国網羅（北海道→沖縄＋河川防災/空港港湾/観光/サーフ）。
const PLAYLISTS = DEFAULT_PLAYLISTS;
// 検索は100ユニット/回と高価。チャンネル群が地域網羅を担うので、検索は新規/未登録カメラの発見用。
// 全部を毎回は回せないので、SEARCHES_PER_RUN 語ずつ順番に使う。
const SEARCH_QUERIES = [
  "ライブカメラ", "富士山 ライブ", "海 ライブカメラ", "空港 ライブカメラ",
  "河川 ライブカメラ", "道路 ライブカメラ", "サーフ ライブカメラ", "live camera japan",
  // 追加（現在ライブ中カメラを全ch横断で拾う・カテゴリ網羅）
  "湖 ライブカメラ", "温泉 ライブカメラ", "商店街 ライブカメラ", "展望台 ライブカメラ",
  "駅 ライブカメラ", "港 ライブカメラ", "夜景 ライブカメラ", "城 ライブカメラ",
  // 種類をさらに広げる
  "スキー場 ライブカメラ", "動物園 ライブカメラ", "水族館 ライブカメラ", "神社 ライブカメラ", "高速道路 ライブカメラ",
  "ダム ライブカメラ", "漁港 ライブカメラ", "鉄道 ライブカメラ", "桜 ライブカメラ", "紅葉 ライブカメラ", "滝 ライブカメラ",
  "離島 ライブカメラ", "火山 ライブカメラ", "キャンプ場 ライブカメラ", "定点カメラ ライブ", "お天気カメラ ライブ", "野鳥 ライブカメラ",
  // 都道府県ごと
  ...("北海道 青森 岩手 宮城 秋田 山形 福島 茨城 栃木 群馬 埼玉 千葉 東京 神奈川 新潟 富山 石川 福井 山梨 長野 岐阜 静岡 愛知 三重 " +
    "滋賀 京都 大阪 兵庫 奈良 和歌山 鳥取 島根 岡山 広島 山口 徳島 香川 愛媛 高知 福岡 佐賀 長崎 熊本 大分 宮崎 鹿児島 沖縄").split(" ").map((p) => `${p} ライブカメラ`),
];
const SEARCHES_PER_RUN = 16;
// 8時間ごとに1つ進む番号。検索語の順番と「1日1回」の判定に使う（BUILD_SLOT は動作確認用）
const SLOT = Number(process.env.BUILD_SLOT || Math.floor(Date.now() / (8 * 3600e3)));
const DEEP = SLOT % 3 === 0; // 1日3回のうち1回だけ、再生リストを2ページ目まで見る
const EXTRA_CHANNELS_PER_RUN = 100;
// チャンネルごと調べたときは、カメラと関係ない配信（雑談・ゲームなど）が混じるので、題名にカメラらしい語があるものだけ候補にする
const CAMERA_TITLE_RX = /カメラ|camera|\bcam\b|定点|監視|ライブ映像|河川|海岸|漁港|ビーチ|beach/i;
const PLAYLIST_PAGES = DEEP ? 2 : 1; // 1プレイリストあたり最大ページ数（50件/ページ）。500本超に拡大したためクォータ配慮で2ページ（発掘時も2ページで実効確認済み）

// ===== YouTube =====
const YT = "https://www.googleapis.com/youtube/v3";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FETCH_TIMEOUT_MS = 20000; // 応答が無い通信でジョブが止まり続けないように
// 一時障害とみなして再試行する理由（2026-10 に backendError 1回でビルド全体が落ちる失敗が4回発生）
const YT_TRANSIENT = new Set(["backendError", "internalError", "serviceUnavailable", "network"]);
let ytUnits = 0; // 使ったユニット数（失敗した呼び出しも数えられる）
async function ytJson(path, params, tries = 3) {
  const usp = new URLSearchParams({ ...params, key: YT_KEY });
  for (let attempt = 1; ; attempt++) {
    let e;
    ytUnits += path === "search" ? 100 : 1;
    try {
      const res = await fetch(`${YT}/${path}?${usp}`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (res.ok) return await res.json(); // 本文の途中切れ等も catch 側で通信エラー扱い→再試行
      let r=`${res.status}`; try { const j=await res.json(); r=j?.error?.errors?.[0]?.reason||r; } catch {}
      e=new Error(`YT ${path}: ${r}`); e.reason=r; e.status=res.status;
    } catch (x) {
      e=new Error(`YT ${path}: ${x.name==="TimeoutError"?"timeout":x.message}`); e.reason="network";
    }
    const transient = YT_TRANSIENT.has(e.reason) || e.status >= 500;
    if (!transient || attempt >= tries) throw e;
    console.warn(`  ${e.message} → ${attempt}回目失敗、再試行`);
    await sleep(1000 * 2 ** (attempt - 1)); // 1秒, 2秒
  }
}
// チャンネルの新着1ページから、題名がカメラらしいものだけ
async function ytChannelCameraIds(pid) {
  const d = await ytJson("playlistItems", { part: "snippet", maxResults: "50", playlistId: pid });
  return (d.items || []).filter((it) => CAMERA_TITLE_RX.test(it?.snippet?.title || "")).map((it) => it.snippet.resourceId?.videoId).filter(Boolean);
}
async function ytPlaylistIds(pid) {
  const ids=[]; let token="";
  for (let p=0;p<PLAYLIST_PAGES;p++){ const d=await ytJson("playlistItems",{part:"contentDetails",maxResults:"50",playlistId:pid,...(token?{pageToken:token}:{})}); for (const it of d.items||[]) if (it?.contentDetails?.videoId) ids.push(it.contentDetails.videoId); token=d.nextPageToken||""; if(!token)break; }
  return ids;
}
async function ytSearchIds(q) {
  const d=await ytJson("search",{part:"snippet",type:"video",eventType:"live",regionCode:"JP",relevanceLanguage:"ja",maxResults:"50",q});
  return (d.items||[]).map(i=>i?.id?.videoId).filter(Boolean);
}
let quotaHit = false; // YouTube日次クォータ/レート超過の検知。超過時は不完全なカタログで既存を上書きしない。
let ytSkipped = 0;    // 再試行しても取れず飛ばした videos.list の回数（50件単位）。不完全さの判定に quotaHit と併用。
const checkedIds = new Set(); // 今回 videos.list で実際に確認できた動画ID（ライブ終了も含む）
async function ytVideosLive(ids) {
  const cams=[];
  for (let i=0;i<ids.length;i+=50){
    let d;
    try { d=await ytJson("videos",{part:"snippet,status,liveStreamingDetails",id:ids.slice(i,i+50).join(",")}); }
    catch(e){
      if(e.reason==="quotaExceeded"||e.reason==="rateLimitExceeded"){ quotaHit=true; console.warn("  videos.list クォータ超過→以降スキップ"); break; }
      ytSkipped++; console.warn(`  videos.list ${i}〜${i+49}件目を飛ばす（${e.message}）`); continue; // 1回の障害でビルド全体を落とさない
    }
    ids.slice(i,i+50).forEach((id)=>checkedIds.add(id));
    for (const v of d.items||[]) {
      const c = youtubeToCamera(v);
      if (c) cams.push(c);
    }
  }
  return cams;
}
async function fetchYouTube(prevYt = [], seeds = []) {
  const prevIds = prevYt.map((c) => c.id.replace(/^yt:/, ""));
  if (!YT_KEY) { console.warn("  (YOUTUBE_API_KEY未設定→YouTubeスキップ)"); return []; }
  const idSet=new Set();
  for (const pid of PLAYLISTS) {
    // playlistNotFound は実在する再生リストでも断続的に返る（2026-10 の調査で6件中4件が後で実在）→少し待って1回だけ再試行
    for (let t=0;t<2;t++) {
      try { (await ytPlaylistIds(pid)).forEach(id=>idSet.add(id)); break; }
      catch(e){
        if(e.reason==="playlistNotFound"&&t===0){ await sleep(2000); continue; }
        console.warn("  playlist失敗",pid,e.message); if(e.reason==="quotaExceeded"||e.reason==="rateLimitExceeded")quotaHit=true; break;
      }
    }
  }
  // 前回までに見つかった配信のチャンネルのうち、登録していないもの
  const known = new Set(PLAYLISTS);
  const extra = [...new Set(prevYt.map((c) => c.channelId).filter((id) => /^UC/.test(id || "")).map((id) => "UU" + id.slice(2)))].filter((p) => !known.has(p)).sort();
  const extraNow = extra.length <= EXTRA_CHANNELS_PER_RUN ? extra : Array.from({ length: EXTRA_CHANNELS_PER_RUN }, (_, i) => extra[(SLOT * EXTRA_CHANNELS_PER_RUN + i) % extra.length]);
  if (!quotaHit) for (const pid of extraNow) {
    try { (await ytChannelCameraIds(pid)).forEach((id) => idSet.add(id)); }
    catch (e) { if (e.reason === "quotaExceeded" || e.reason === "rateLimitExceeded") { quotaHit = true; break; } } // 新着を公開していないチャンネルは飛ばす
  }
  const queries = Array.from({ length: SEARCHES_PER_RUN }, (_, i) => SEARCH_QUERIES[(SLOT * SEARCHES_PER_RUN + i) % SEARCH_QUERIES.length]);
  console.log(`  YouTube: 再生リスト ${PLAYLISTS.length}件×${PLAYLIST_PAGES}ページ・未登録チャンネル ${extraNow.length}/${extra.length}件・検索「${queries[0]}」〜「${queries.at(-1)}」`);
  for (const q of queries) { try { (await ytSearchIds(q)).forEach(id=>idSet.add(id)); } catch(e){ console.warn("  search失敗",q,e.message); if(e.reason==="quotaExceeded"||e.reason==="rateLimitExceeded"){quotaHit=true;break;} } }
  // 前回公開していた配信も候補に足す。長く続く配信はチャンネルの新着100件から押し出され、再生リストだけでは見つからなくなる。
  // 続いているかは videos.list が判定するので、終わった配信が残ることはない（約1,400件で28ユニット）。
  seeds.forEach((s) => idSet.add(s.id));
  const before=idSet.size; prevIds.forEach(id=>idSet.add(id));
  console.log(`  YouTube: 候補 ${before}件＋前回公開分から ${idSet.size-before}件`);
  const seedById = new Map(seeds.map((s) => [`yt:${s.id}`, s]));
  const cams=(await ytVideosLive([...idSet])).map((c) => withSeedPosition(c, seedById));
  console.log(`  YouTube: ライブ ${cams.length}件（うち自治体の位置データつき ${cams.filter((c) => seedById.has(c.id)).length}件）・使用 約${ytUnits}ユニット`);
  return cams;
}

// ===== Windy =====
const WINDY = "https://api.windy.com/webcams/api/v3/webcams";
let windyIncomplete = false; // 取得できなかった矩形があるか（前回公開分で補う判定に使う）
async function windyPage(r, offset, tries = 3) {
  const usp = new URLSearchParams({ bbox: `${r.n},${r.e},${r.s},${r.w}`, include: "categories,images,location,player,urls", limit: "50", offset: String(offset) });
  for (let attempt = 1; ; attempt++) {
    let msg, retry = true;
    try {
      const res = await fetch(`${WINDY}?${usp}`, { headers: { "x-windy-api-key": WINDY_KEY }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (res.ok) return (await res.json()).webcams || [];
      msg = `HTTP ${res.status}`; retry = res.status === 429 || res.status >= 500;
    } catch (e) { msg = e.name === "TimeoutError" ? "timeout" : e.message; }
    if (!retry || attempt >= tries) throw new Error(msg);
    await sleep(1000 * 2 ** (attempt - 1));
  }
}
async function fetchWindy() {
  if (!WINDY_KEY) { console.warn("  (WINDY_API_KEY未設定→Windyスキップ)"); return []; }
  const byId=new Map();
  // 地方ごとの矩形＋飛び地（伊勢志摩など）を順に取得。重複は byId で除く。
  for (const r of REGIONS.flatMap((g)=>regionBoxes(g).map((b)=>({...b,name:g.name})))) {
    for (let offset=0;offset<500;offset+=50) { // 2026-10時点の最大は中部400件＝上限500で取りこぼしなし
      let list;
      try { list=await windyPage(r,offset); }
      catch(e){ windyIncomplete=true; console.warn(`  Windy ${r.name} 取得失敗（${e.message}）→この地方の残りを飛ばす`); break; } // 例外でビルド全体を落とさない
      for (const w of list) { const c=windyToCamera(w); if (c && c.status!=="offline" && !byId.has(c.id)) byId.set(c.id,c); }
      if (list.length<50) break;
      await sleep(200);
    }
  }
  console.log(`  Windy: 稼働 ${byId.size}件`);
  return [...byId.values()];
}

// 公開中のカタログ（前回ビルド結果）を取得。
const DEPLOYED_URL = "https://yosukeokawa7751-wq.github.io/live-cam-japan/data/catalog.json";
async function fetchDeployedCatalog() {
  try {
    const res = await fetch(`${DEPLOYED_URL}?cb=${Date.now()}`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) return null;
    const d = await res.json();
    return Array.isArray(d.cameras) ? d.cameras : null;
  } catch { return null; }
}
// 自治体が公開している正確な位置があれば、名前からの推定より優先する
function withSeedPosition(c, seedById) {
  const s = seedById.get(c.id);
  return s ? { ...c, lat: s.lat, lng: s.lng, approxLocation: false, region: regionOf(s.lat, s.lng) || c.region } : c;
}
// カメラの title/place から座標・地域・分類を現在の geo.js で再計算（辞書更新を反映）。
function regeocode(c) {
  return { ...c, ...locateByName(c.title, c.place || ""), category: guessCategory(c.title, c.place || "") };
}

async function main() {
  console.log("公開用カタログを生成中…");
  // 前回の公開分。①続いている配信の再確認の候補 ②取得に失敗した分の補い に使う（読めなくても続行）。
  const prev = (await fetchDeployedCatalog()) || [];
  const prevYt = prev.filter((c) => c.source === "youtube"), prevWindy = prev.filter((c) => c.source === "windy");
  const seeds = JSON.parse(await readFile(join(__dirname, "youtube-seeds.json"), "utf8")).videos;
  const seedById = new Map(seeds.map((s) => [`yt:${s.id}`, s]));
  const [yt, windy] = await Promise.all([fetchYouTube(prevYt, seeds), fetchWindy()]);

  // YouTube取得が不完全か（日次クォータ超過、または再試行しても取れず飛ばした分がある）
  const ytIncomplete = quotaHit || ytSkipped > 0;
  if (ytSkipped) console.warn(`⚠ videos.list を ${ytSkipped}回分（最大${ytSkipped*50}件）飛ばした`);

  const byId = new Map();
  const add = (list) => { let n = 0; for (const c of list) if (!byId.has(c.id)) { byId.set(c.id, c); n++; } return n; };
  add(yt); add(windy);
  // 取得が不完全なときは、今回確認できなかった分だけ公開中カタログで補う（確認できて終了と分かった配信は戻さない）。
  // 補った分の lastChecked は元のまま残る＝画面側で「最終確認から24時間超」を要確認として表示できる。
  if (ytIncomplete) {
    // 前回公開後に除外の決まりを変えた場合、補った分から戻ってこないように同じ判定を通す
    const n = add(prevYt.filter((c) => !checkedIds.has(c.id.replace(/^yt:/, ""))).map(regeocode)
      .filter((c) => !isExcludedYoutube(c.title, c.place || "", c.region)).map((c) => withSeedPosition(c, seedById)));
    console.warn(`⚠ YouTube取得が不完全→今回 ${yt.length}件に、公開中カタログから ${n}件を補う`);
  }
  if (windyIncomplete) { // Windyだけ落ちたときに約1,500件が黙って消えるのを防ぐ。画像が2日以上前のものは停止とみなす既存基準に合わせる
    const n = add(prevWindy.filter((c) => c.lastChecked && Date.now() - new Date(c.lastChecked).getTime() < 48 * 3600e3
      && (!c.place || /Japan$/.test(c.place)))); // 国外（韓国など）は除外の決まりどおり戻さない
    console.warn(`⚠ Windy取得が不完全→今回 ${windy.length}件に、公開中カタログから ${n}件を補う`);
  }
  const cameras = [...byId.values()];

  // 既存カタログ保護: 0件、または補っても不完全(<FLOOR)なら、デプロイせず exit1 で中止
  // （deploy.yml の後続 upload/deploy をスキップ＝直前の公開カタログを維持）。通常は総数≈2,900件。
  const FLOOR = 2000;
  if (!cameras.length || ((ytIncomplete || windyIncomplete) && cameras.length < FLOOR)) {
    console.error(`✗ ${!cameras.length ? "生成0件" : `取得が不完全(${cameras.length}件<${FLOOR})`}。既存カタログ保護のためデプロイ中止。`);
    process.exit(1);
  }
  const payload={ generatedAt:new Date().toISOString(), count:cameras.length, cameras };
  await writeFile(OUT, JSON.stringify(payload), "utf8");
  console.log(`✓ ${cameras.length}件を ${OUT} に出力`);
}
main().catch(e=>{ console.error("✗ 失敗:", e.message); process.exit(1); });
