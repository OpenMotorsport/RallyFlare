// harness/lib/scenario.mjs — 対策後モックの180秒シナリオ(オラクル)を読み込み、実検知エンジンへ流す共通部品
//
// オラクル = mockup/js の course-data.js + scenario-data.js + ss-area.js + sim-engine-after.js(vm で読み込む。
// tools/replay.mjs と同じ組み合わせ)。SimEngine.clock.t を設定して state() を呼ぶと、その時刻の
// {cars, alerts, summary} を「受信済みの記録から毎回作り直す」形で返す(時刻は秒)。
//
// 実エンジン(public/js/detect.js)は増分ステートマシンなので、シナリオの記録を受信時刻順に
// ingestPoint / ingestEvent し、管制コンソールと同じく1秒ごとに evaluate(now) を呼んで再現する。
// 時刻はデモ秒 ×1000 の ms(t = 測位時刻、received = 受信時刻 = deliveredAt)。
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const require = createRequire(import.meta.url);
export const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

// ---- オラクル(モック)を読み込む ----
const mockJs = join(root, "mockup", "js");
const code =
  readFileSync(join(mockJs, "course-data.js"), "utf8") +
  readFileSync(join(mockJs, "scenario-data.js"), "utf8") +
  readFileSync(join(mockJs, "ss-area.js"), "utf8") +
  readFileSync(join(mockJs, "sim-engine-after.js"), "utf8") +
  "; __out = { SimEngine, SCRIPT_EVENTS, COMM_LOSS, DEMO, EVENT, SS_AREA, POIS, inSsArea," +
  " TRACK_MODEL_AREA, TRACK_MODEL, DETECTION_RULES };";
const ctx = { __out: null };
vm.createContext(ctx);
vm.runInContext(code, ctx);
export const mock = ctx.__out;

// vm の別レルムで作られた配列・オブジェクトは deepEqual で別物扱いになるので、JSON で持ち込む
export function plain(x) { return JSON.parse(JSON.stringify(x)); }

/** オラクルの時刻 T(秒)の状態 */
export function oracleAt(T) {
  mock.SimEngine.clock.t = T;
  return mock.SimEngine.state();
}

/** オラクルの記録(受信済み)→ 実エンジン history() と同じ形 [{t(ms),lat,lon,spdKph,inSs}] */
export function oracleHistory(carNo, T) {
  return mock.SimEngine.history(carNo, T).map(function (f) {
    return { t: f.t * 1000, lat: f.latlng[0], lon: f.latlng[1], spdKph: f.spdKph, inSs: f.inSs };
  });
}

// ---- 実画面ロジック・実エンジン ----
export const LapGeo = require(join(root, "public", "js", "geo.js"));
// detect.js は classic script として bare な LapGeo を参照する(ブラウザでは geo.js のトップレベル const)
globalThis.LapGeo = LapGeo;
export const { LapDetect, DETECTION_RULES } = require(join(root, "public", "js", "detect.js"));
export const RallyCourseBuilder = require(join(root, "public", "lib", "course-builder.js"));

/** コース登録画面と同じ経路(RallyCourseBuilder.buildTrackModel)で、モックの SSエリア+POI を track-model にする */
export function demoTrackModel() {
  return RallyCourseBuilder.buildTrackModel({
    event: mock.EVENT.code,
    areas: [{ id: mock.SS_AREA.id, name: mock.SS_AREA.name, vertices: plain(mock.SS_AREA.polygon) }],
    pois: plain(mock.POIS).map(function (p) { return { id: p.id, name: p.name, label: p.label, latlng: p.latlng }; }),
  });
}

/**
 * シナリオを実エンジンへ流す。course は LapGeo.buildCourse の結果(null = コース未登録)。
 * 0〜until 秒を 1 秒刻みで進め、各時刻で「受信済みになった点 → 発報イベント」の順に渡してから
 * evaluate(T*1000) を呼ぶ(console.html の feed → 1秒ごとの render と同じ順)。
 * onTick(T, state, det) を各時刻で呼ぶ。
 * opts.pollSec を与えると、取り込みをその秒数ごとにまとめる(state.php の5秒ポーリング相当)。
 * evaluate は毎秒呼ぶ。
 */
export function runEngine(course, onTick, opts) {
  opts = opts || {};
  const end = opts.until === undefined ? mock.DEMO.durationSec : opts.until;
  const pollSec = opts.pollSec || 1;
  const det = LapDetect.createDetector(course);
  const points = [];
  mock.SimEngine._carsRt.forEach(function (rt) {
    rt.fixes.forEach(function (f) {
      points.push({ car: String(rt.car.no), at: f.deliveredAt, f: f });
    });
  });
  points.sort(function (a, b) { return (a.at - b.at) || (a.f.t - b.f.t); });
  const events = plain(mock.SCRIPT_EVENTS).sort(function (a, b) { return a.t - b.t; });
  let pi = 0, ei = 0;
  for (let T = 0; T <= end; T++) {
    if (T % pollSec !== 0) { if (onTick) onTick(T, det.evaluate(T * 1000), det); continue; }
    while (pi < points.length && points[pi].at <= T) {
      const p = points[pi++];
      det.ingestPoint(p.car, {
        t: p.f.t * 1000, lat: p.f.latlng[0], lon: p.f.latlng[1],
        spdMps: p.f.spdKph / 3.6, acc: 8, received: p.at * 1000,
      });
    }
    while (ei < events.length && events[ei].t <= T) {
      const e = events[ei++];
      det.ingestEvent(String(e.car), { t: e.t * 1000, type: e.type, lat: null, lon: null });
    }
    const state = det.evaluate(T * 1000);
    if (onTick) onTick(T, state, det);
  }
  return det;
}
