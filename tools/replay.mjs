#!/usr/bin/env node
// replay.mjs — モックの180秒シナリオを実サーバー(<base>/api/)へ実時間で送信するツール
//
// 使い方:
//   初回:   node tools/replay.mjs --invite "<招待リンク>" [--base http://localhost:8330]
//   2回目〜: node tools/replay.mjs [--base http://localhost:8330] [--name "リプレイテスト"] [--speed 1] [--loops 1]
//
// 認証(docs/auth.md 6章):
//   イベント作成には主催者アカウントのパスキーが要る。このツールはソフトウェア認証器(harness/lib/soft-authn.mjs)を使う。
//   管理画面(admin.html)で主催者を招待し、そのリンクを --invite で渡すと、パスキーを登録して鍵を
//   リポジトリ直下の .env.replay-passkey.json(git 追跡外)に保存する。以後はその鍵でログインする。
//   パスキーは origin に紐づくので、鍵は --base の origin ごとに保存する。
//   localhost 以外の base でも動く(Origin と rpId は --base から導く)。127.0.0.1 はパスキーが使えないので localhost を使う。
//
// 動作:
//   1. ログイン(初回は --invite で登録)してイベントを作成(event.php)
//      ※ 先に php -S localhost:8330 -t public でサーバーを起動し、data/config.php を置いておく
//   2. 対策後モックの track-model(SSエリアのポリゴン1件 + POI 3件)を保存(track.php)。走行ルートの線は送らない
//   3. シナリオの全ゼッケンをエントリー登録(entries.php)し、返った参加トークンを付けて送る
//   4. モックの15台のフィックスを、実時間に合わせて batch 送信(通信途絶の一括同期も再現)
//   5. #5 SOS / #7 OK を台本どおりの時刻に送信
//
// 検知(停止30秒など)は実時間で判定されるため、--speed は 1 を推奨。
// speed>1 ではイベントの並びは確認できるが、閾値の発火タイミングは本来とずれる。

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";
import { SoftAuthenticator } from "../harness/lib/soft-authn.mjs";

const __dir = dirname(fileURLToPath(import.meta.url));
const mockJs = join(__dir, "..", "mockup", "js");
const KEY_FILE = join(__dir, "..", ".env.replay-passkey.json");

// ---- 引数 ----
const args = process.argv.slice(2);
function argOf(name, def) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : def;
}
const INVITE = argOf("--invite", null);
const BASE = argOf("--base", "http://localhost:8330").replace(/\/$/, "");
const NAME = argOf("--name", "リプレイテスト(モックシナリオ)");
const SPEED = Number(argOf("--speed", "1"));
const LOOPS = Number(argOf("--loops", "1"));
const ORIGIN = new URL(BASE).origin;
const RPID = new URL(BASE).hostname;

// ---- モックのシナリオを読み込む ----
const code =
  readFileSync(join(mockJs, "course-data.js"), "utf8") +
  readFileSync(join(mockJs, "scenario-data.js"), "utf8") +
  readFileSync(join(mockJs, "ss-area.js"), "utf8") +
  readFileSync(join(mockJs, "sim-engine-after.js"), "utf8") +
  "; __out = { SimEngine, SCRIPT_EVENTS, TRACK_MODEL_AREA };";
const ctx = { __out: null };
vm.createContext(ctx);
vm.runInContext(code, ctx);
const { SimEngine, SCRIPT_EVENTS, TRACK_MODEL_AREA } = ctx.__out;

// ---- API(セッションクッキーを持ち回る。POST には Origin を付ける) ----
let session = null; // rf_session の値
async function api(path, opts) {
  const headers = Object.assign({}, opts && opts.headers);
  if (session) headers.Cookie = "rf_session=" + session;
  const res = await fetch(BASE + "/api/" + path, Object.assign({}, opts, { headers }));
  for (const c of res.headers.getSetCookie()) {
    const m = /^rf_session=([^;]*)/.exec(c);
    if (m) session = m[1] || null;
  }
  const json = await res.json().catch(() => ({ ok: false, error: "invalid JSON (" + res.status + ")" }));
  if (!json.ok) {
    const e = new Error(path + ": " + (json.error || res.status) + (json.details ? " " + JSON.stringify(json.details) : ""));
    e.status = res.status;
    throw e;
  }
  return json;
}
function post(path, body) {
  return api(path, { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN }, body: JSON.stringify(body) });
}

// ---- パスキー(鍵は origin ごとに .env.replay-passkey.json へ) ----
function loadKeys() {
  return existsSync(KEY_FILE) ? JSON.parse(readFileSync(KEY_FILE, "utf8")) : {};
}
function saveKey(auth) {
  const all = loadKeys();
  all[ORIGIN] = auth.toJSON();
  writeFileSync(KEY_FILE, JSON.stringify(all, null, 2) + "\n");
}

function usage() {
  console.error([
    "このツールでイベントを作るには、主催者アカウントのパスキーが必要です(" + ORIGIN + " 用の鍵がありません)。",
    "",
    "手順:",
    "  1. 管理者で " + BASE + "/admin.html を開き、主催者を招待する(メールアドレスを入力して送信)",
    "     ※ 管理者がまだいなければ " + BASE + "/account.html で管理者メールを入力し、届いた招待で先に管理者を登録する",
    "  2. 画面に表示された招待リンク(" + BASE + "/account.html?invite=...)をコピーする",
    "  3. node tools/replay.mjs --base " + BASE + ' --invite "<招待リンク>"',
    "     鍵は .env.replay-passkey.json に保存され、2回目からは --invite なしで動きます。",
  ].join("\n"));
  process.exit(1);
}

/** 招待リンクでパスキーを登録する(登録と同時にセッションが発行される) */
async function registerWithInvite(link) {
  let token;
  try {
    token = new URL(link).searchParams.get("invite");
  } catch (e) {
    token = null;
  }
  if (!token) throw new Error("招待リンクに invite=... がありません: " + link);
  const info = await post("auth.php?a=invite-info", { token });
  console.log("招待: " + info.email + "(" + info.role + ")にパスキーを登録します");
  const auth = SoftAuthenticator.create();
  const o = await post("auth.php?a=register-options", { token });
  const credential = auth.register({ challenge: o.publicKey.challenge, rpId: RPID, origin: ORIGIN, userHandle: o.publicKey.user.id });
  const fin = await post("auth.php?a=register-finish", { challengeId: o.challengeId, token, label: "tools/replay.mjs", credential });
  saveKey(auth);
  console.log("パスキーを登録し、鍵を .env.replay-passkey.json に保存しました");
  return fin.user;
}

async function loginWithKey(saved) {
  const auth = SoftAuthenticator.fromJSON(saved);
  const o = await post("auth.php?a=login-options", {});
  const credential = auth.login({ challenge: o.publicKey.challenge, rpId: RPID, origin: ORIGIN });
  saveKey(auth); // signCount を進めた状態で保存する(失敗しても巻き戻さない)
  try {
    const fin = await post("auth.php?a=login-finish", { challengeId: o.challengeId, credential });
    return fin.user;
  } catch (e) {
    if (e.status === 401) {
      console.error("保存済みのパスキーでログインできませんでした(停止・パスキー初期化・別サーバーの可能性)。");
      console.error("管理画面で再招待し、--invite で登録し直してください。");
      process.exit(1);
    }
    throw e;
  }
}

async function main() {
  // 0. ログイン(初回は招待リンクで登録)
  const saved = loadKeys()[ORIGIN];
  let user;
  if (INVITE) user = await registerWithInvite(INVITE);
  else if (saved) user = await loginWithKey(saved);
  else usage();
  console.log("ログイン: " + user.email + "(" + user.role + ")");

  // 1. イベント作成
  const ev = await post("event.php", { name: NAME });
  console.log("イベント作成: code=" + ev.code + " orgKey=" + ev.orgKey);
  console.log("管制コンソール: " + BASE + "/console.html?event=" + ev.code + "&key=" + ev.orgKey);

  // 2. track-model 保存
  // POI の label(SP / S / F)は地図バッジ用の短い文字。コース地理データはこれとSSエリアのポリゴンだけ
  const labels = { "SP": "SP", "SS1-S": "S", "SS1-F": "F" };
  const track = JSON.parse(JSON.stringify(TRACK_MODEL_AREA));
  track.event = ev.code;
  for (const f of track.features) {
    if (f.properties.kind === "poi" && labels[f.properties.id]) f.properties.label = labels[f.properties.id];
  }
  await post("track.php", { event: ev.code, track: track }); // ログイン中の所有者として保存(主催者キーでは保存できない)
  console.log("track-model 保存済み(SSエリア " + track.features.filter(f => f.properties.kind === "special").length +
    "件・POI " + track.features.filter(f => f.properties.kind === "poi").length + "件)");

  // 3. 送信計画を組み立てる: 各車のフィックスを deliveredAt(壁時計秒)ごとにまとめる
  //    fix: {t(デモ秒), deliveredAt(デモ秒), spdKph, latlng:[lat,lon], inSs}(inSs は送らない。SSエリア内外はサーバー/管制側が座標から判定する)
  const plan = []; // {at(デモ秒), kind:"batch"|"event", car, points|type}
  for (const rt of SimEngine._carsRt) {
    const groups = new Map(); // deliveredAt -> fixes[]
    for (const f of rt.fixes) {
      if (!groups.has(f.deliveredAt)) groups.set(f.deliveredAt, []);
      groups.get(f.deliveredAt).push(f);
    }
    for (const [at, fixes] of groups) {
      plan.push({ at: at, kind: "batch", car: String(rt.car.no), fixes: fixes });
    }
  }
  for (const e of SCRIPT_EVENTS) {
    plan.push({ at: e.t, kind: "event", car: String(e.car), type: e.type });
  }
  plan.sort((a, b) => a.at - b.at);

  // 4. 全ゼッケンをエントリー登録し、参加トークンを受け取る
  const cars = [...new Set(plan.map((p) => p.car))];
  const added = await post("entries.php?a=add", { event: ev.code, cars: cars });
  const tokens = {};
  for (const e of added.entries) tokens[e.car] = e.token;
  console.log("エントリー登録: " + cars.length + "台(" + cars.join(", ") + ")");
  console.log("競技者ページ(例 #" + cars[0] + "): " + BASE + "/driver.html?event=" + ev.code +
    "&car=" + encodeURIComponent(cars[0]) + "&token=" + encodeURIComponent(tokens[cars[0]]));

  // 5. 実時間で送信
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let loop = 0; loop < LOOPS; loop++) {
    const wall0 = Date.now(); // このループの開始壁時計 = デモt0
    console.log("--- リプレイ開始 (" + (loop + 1) + "/" + LOOPS + ") 180秒 × 1/" + SPEED);
    for (const item of plan) {
      const wallAt = wall0 + (item.at * 1000) / SPEED;
      const wait = wallAt - Date.now();
      if (wait > 0) await sleep(wait);
      try {
        if (item.kind === "batch") {
          await post("ingest.php", {
            v: 1, type: "batch", event: ev.code, car: item.car, token: tokens[item.car],
            points: item.fixes.map((f) => ({
              t: wall0 + (f.t * 1000) / SPEED,
              lat: f.latlng[0], lon: f.latlng[1],
              spd: Math.round((f.spdKph / 3.6) * 100) / 100, // m/s(受信機出力の想定)
              acc: 8,
            })),
          });
        } else {
          await post("ingest.php", {
            v: 1, type: item.type, event: ev.code, car: item.car, token: tokens[item.car],
            t: Date.now(),
            lat: undefined, lon: undefined, trigger: "manual",
          });
          console.log(`t=${item.at}s  #${item.car} ${item.type.toUpperCase()} 送信`);
        }
      } catch (e) {
        console.error("送信エラー:", e.message);
      }
      if (item.kind === "batch" && item.at % 60 < 0.1) {
        console.log(`t=${Math.round(item.at)}s …送信中`);
      }
    }
    console.log("--- ループ完了");
  }
  console.log("リプレイ終了。管制コンソールで結果を確認できます:");
  console.log(BASE + "/console.html?event=" + ev.code + "&key=" + ev.orgKey);
}

main().catch((e) => { console.error(e); process.exit(1); });
