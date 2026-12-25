#!/usr/bin/env node
// ============================================================================
// fetch-public.mjs ― 国・県が公開している静止画カメラ（道路・灯台・火山・国立公園など）の状態を確かめて
//                    ../data/public.json を作る（APIキー不要）。
//
// 使い方:
//   node tools/fetch-public.mjs            （data/public.json を更新）
//   node tools/fetch-public.mjs <出力先>    （別ファイルに書く・動作確認用）
//
// 入力は tools/public-cams.json（登録簿。カメラの追加・削除はそちらを直す）。種類ごとの扱い:
//   ・画像のURLが決まっているもの（道路・灯台・栃木県）
//       HEAD で最終更新時刻と大きさを見る。STALE_H 時間以上更新が無い／「調整中」などの代替画像なら停止。
//   ・kind: "jma-volcam"（気象庁の火山カメラ）
//       画像名が約2分ごとに変わり、数時間で消える。ページの file_array[0] が最新。
//       CI の時点の画像は次のビルドまで持たないので、latestPage を渡して画面側（sources.js の latestImage）で最新を引く。
//   ・kind: "env-sizenken"（環境省 インターネット自然研究所）
//       画像名が毎時変わる。画面側からは引けない（CORS なし）ので、ビルド時点の最新画像と撮影時刻を渡す。
//
// 安全策: 通信できなかったカメラは停止と断定せず、手元の data/public.json の判定を引き継ぐ。
// 半分以上が確認できなければ何も書かずに終わる（リポジトリの取得済みデータをそのまま配信する）。Node 18+。
// ============================================================================
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { parseVolcamPage } from "../cameras.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REGISTRY = join(__dirname, "public-cams.json");
const OUT = process.argv[2] ? resolve(process.argv[2]) : join(__dirname, "..", "data", "public.json");
const STALE_H = 6;       // 道路・灯台は数分〜10分ごとの更新。これ以上止まっていたら停止とみなす
const ENV_STALE_H = 26;  // 国立公園は毎時の更新（夜は送信を休むカメラもある）
const PER_SEC = 20;      // 全体の速さの上限（約700件で35秒）。提供元を混ぜて回るので、1か所あたりは毎秒数件まで
const UA = { "User-Agent": "Mozilla/5.0 (live-cam-japan)" };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let nextSlot = Date.now();
async function request(url, method = "GET", tries = 2) {
  for (let attempt = 1; ; attempt++) {
    const slot = Math.max(Date.now(), nextSlot);
    nextSlot = slot + 1000 / PER_SEC;
    if (slot > Date.now()) await sleep(slot - Date.now());
    try {
      const res = await fetch(url, { method, headers: UA, signal: AbortSignal.timeout(15000) });
      if (res.status >= 500 && attempt < tries) { await sleep(1500); continue; }
      return res;
    } catch (e) {
      if (attempt >= tries) throw e;
      await sleep(1500);
    }
  }
}

const hoursAgo = (iso) => (Date.now() - Date.parse(iso)) / 3600e3;
const OFF_NOTE = {
  gone: "提供元で画像が公開されていない状態",
  stale: `提供元の画像が${STALE_H}時間以上更新されていない状態`,
  placeholder: "提供元で調整中（カメラ停止・保守中の可能性）",
};

const UNCHECKED_NOTE = "自動確認ができていないカメラ（画像が古い場合があります）";

// それぞれ { status, note?, …上書きする項目 } を返す。確認できなければ例外を投げる（＝前回の判定を引き継ぐ）
async function checkImage(cam, group) {
  let res = await request(cam.image, "HEAD");
  if (res.status === 405) { res = await request(cam.image); await res.body?.cancel(); } // HEAD を受け付けない提供元（栃木県）は、本文を読まずにヘッダーだけ使う
  if (res.status === 404 || res.status === 410) return { status: "offline", note: OFF_NOTE.gone };
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (!(res.headers.get("content-type") || "").startsWith("image/")) return { status: "offline", note: OFF_NOTE.gone };
  const size = Number(res.headers.get("content-length") || 0), at = res.headers.get("last-modified");
  if (at && hoursAgo(at) > STALE_H) return { status: "offline", note: OFF_NOTE.stale };
  if ((group.placeholders || []).includes(size)) return { status: "offline", note: OFF_NOTE.placeholder };
  return { status: "reported", size };
}

async function checkVolcam(cam, group) {
  const page = `${group.page}?VC=${cam.code}`;
  const res = await request(page);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const latest = parseVolcamPage(await res.text(), page);
  const extra = { detailUrl: page, latestPage: page };
  if (!latest || hoursAgo(latest.shotAt) > STALE_H) return { ...extra, status: "offline", note: "提供元に最近の画像がない状態（カメラ停止・保守中の可能性）", imageUrl: latest?.url || group.page };
  return { ...extra, status: "reported", imageUrl: latest.url, shotAt: latest.shotAt };
}

// 例: ./camera_img/46_c/image/2026/12/25/NCS20261225180002520.jpg（名前に日本時間の撮影時刻が入っている）
const ENV_RX = /camera_img\/[^"'\s]+?\/[A-Z]+(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)\d*\.jpg/i;
async function checkEnv(cam, group) {
  const page = `${group.page}view_new.php?no=${cam.no}`;
  const res = await request(page);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const m = (await res.text()).match(ENV_RX);
  const extra = { detailUrl: page };
  if (!m) return { ...extra, status: "offline", note: OFF_NOTE.gone, imageUrl: page };
  const shotAt = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+09:00`).toISOString();
  const img = { ...extra, imageUrl: new URL(m[0], group.page).href, shotAt };
  if (hoursAgo(shotAt) > ENV_STALE_H) return { ...img, status: "offline", note: "提供元の画像が1日以上更新されていない状態" };
  return { ...img, status: "reported", note: "約1時間ごとの静止画。いちばん新しい画像は元ページにあります" };
}
const CHECK = { "jma-volcam": checkVolcam, "env-sizenken": checkEnv };

function toCamera(cam, group, r) {
  const { size, ...rest } = r;
  const detailUrl = cam.page || group.page;
  const c = {
    id: cam.id, title: cam.title, place: cam.place, category: cam.category || group.category,
    lat: cam.lat ?? null, lng: cam.lng ?? null, approxLocation: !!cam.approx,
    embedType: "image", imageUrl: cam.image,
    detailUrl, credit: group.credit, sourceUrl: group.page, ...rest,
  };
  return c;
}

async function main() {
  const { groups } = JSON.parse(await readFile(REGISTRY, "utf8"));
  const prev = new Map();
  try { for (const c of JSON.parse(await readFile(OUT, "utf8")).cameras || []) prev.set(c.id, c); } catch { /* 初回 */ }

  const jobs = groups.flatMap((g) => g.cams.map((cam, n) => ({ g, cam, at: (n + 0.5) / g.cams.length }))).sort((a, b) => a.at - b.at); // 提供元を均等に混ぜる
  console.log(`公共カメラ: ${groups.length}の提供元・${jobs.length}件を確認…`);
  let i = 0;
  const failed = [];
  await Promise.all(Array.from({ length: 10 }, async () => {
    while (i < jobs.length) {
      const job = jobs[i++];
      try { job.r = await (CHECK[job.g.kind] || checkImage)(job.cam, job.g); }
      catch (e) { failed.push(`${job.cam.id}（${e.name === "TimeoutError" ? "timeout" : e.cause?.code || e.message}）`); }
    }
  }));
  if (failed.length) console.warn(`  ⚠ 確認できず ${failed.length}件（前回の判定を引き継ぐ）: ${failed.slice(0, 8).join("、")}${failed.length > 8 ? " ほか" : ""}`);
  if (failed.length * 2 > jobs.length) { console.error("✗ 半分以上が確認できないため書き込まない（取得済みのデータを維持）"); process.exit(1); }

  // 同じ提供元で大きさがぴったり同じ画像が2つ以上あれば、登録していない代替画像かもしれない（実際の写真ではまず起きない）
  for (const g of groups) {
    const by = new Map();
    for (const j of jobs) if (j.g === g && j.r?.size) by.set(j.r.size, [...(by.get(j.r.size) || []), j.cam.title]);
    for (const [size, list] of by) if (list.length > 1) console.warn(`  ⚠ ${g.key}: 同じ大きさ(${size}バイト)の画像が${list.length}件。代替画像なら public-cams.json の placeholders に足す: ${list.slice(0, 4).join("、")}`);
  }

  const order = new Map(groups.flatMap((g) => g.cams).map((c, n) => [c.id, n])); // 書き出しは登録簿の順（差分が読めるように）
  const cameras = jobs.sort((a, b) => order.get(a.cam.id) - order.get(b.cam.id)).map(({ g, cam, r }) => {
    if (r) return toCamera(cam, g, r);
    const p = prev.get(cam.id); // 確認できなかった分は前回の判定と画像。前回も無ければ、URLが決まっているものだけ載せる
    // 栃木県と倉吉は海外からの接続を断るため（HTTP 403）、CI からはいつも確認できない。そのことを画面にも出す
    if (p) return toCamera(cam, g, { status: p.status, note: p.status === "offline" ? p.note : UNCHECKED_NOTE, imageUrl: p.imageUrl, detailUrl: p.detailUrl, ...(p.shotAt ? { shotAt: p.shotAt } : {}), ...(p.latestPage ? { latestPage: p.latestPage } : {}) });
    return cam.image ? toCamera(cam, g, { status: "reported", note: UNCHECKED_NOTE }) : null;
  }).filter(Boolean);

  const off = cameras.filter((c) => c.status === "offline");
  const head = JSON.stringify({ _readme: "tools/fetch-public.mjs が作るファイル（手で編集しない。登録簿は tools/public-cams.json）", generatedAt: new Date().toISOString(), count: cameras.length });
  await writeFile(OUT, `${head.slice(0, -1)},"cameras":[\n${cameras.map((c) => JSON.stringify(c)).join(",\n")}\n]}\n`, "utf8");
  console.log(`✓ 公共カメラ ${cameras.length}件（うち停止 ${off.length}件）を ${OUT} に保存`);
  for (const g of groups) {
    const mine = off.filter((c) => c.sourceUrl === g.page && c.credit === g.credit);
    if (mine.length) console.log(`  停止 ${g.credit}: ${mine.map((c) => c.title).join("、")}`);
  }
}
main().catch((e) => { console.error("✗ 失敗:", e.message); process.exit(1); });
