// scenario-data.js — デモシナリオ定義(依存ゼロ / course-data.js を前提)
//
// このファイルの JSON 構造は docs/rally-mvp.md 7章の
// telemetry-proto メッセージ例・track-model 最小形と 1対1 対応する。
// 本実装ではそれぞれ telemetry-proto / track-model として独立部品化する。

// ---- イベント定義 ----------------------------------------------------
const EVENT = {
  code: "DEMO26",
  name: "RallyFlare デモラリー 2026",
  // アラート表示用の基準時刻(この秒数 + デモ経過秒 を時刻表示する)
  baseClock: 10 * 3600 + 40 * 60, // 10:40:00
};

// ---- track-model 最小形(WGS84 / GeoJSON FeatureCollection 互換) ----
// COURSE_* は course-data.js(OSM実道路座標, [lat,lon])。
// GeoJSON の座標順は [lon, lat] のため変換して格納する。
function toLonLat(latlngs) {
  return latlngs.map(function (p) { return [p[1], p[0]]; });
}

const TRACK_MODEL = {
  v: 1,
  type: "FeatureCollection",
  event: EVENT.code,
  features: [
    {
      type: "Feature",
      properties: { id: "L1", name: "リエゾン1", kind: "liaison", speedLimitKph: 60 },
      geometry: { type: "LineString", coordinates: toLonLat(COURSE_L1) },
    },
    {
      type: "Feature",
      properties: { id: "SS1", name: "雁峰・棚山", kind: "special", bufferM: 30 },
      geometry: { type: "LineString", coordinates: toLonLat(COURSE_SS) },
    },
    {
      type: "Feature",
      properties: { id: "L2", name: "リエゾン2", kind: "liaison", speedLimitKph: 60 },
      geometry: { type: "LineString", coordinates: toLonLat(COURSE_L2) },
    },
  ],
};

// ---- デモ再生設定 ----------------------------------------------------
const DEMO = {
  durationSec: 180,   // 決め打ちタイムラインの長さ(ループ)
  fixIntervalSec: 5,  // 位置の受信間隔(デモ簡略値。実運用はバッチ5〜60秒+異常即時)
};

// ---- 走行速度の既定値(正常車両の生成に使用) ------------------------
const PACE = {
  liaisonMps: 13.9, // 約50km/h(制限60の一般道を法定内で移動)
  specialMps: 23.6, // 約85km/h(SS内平均)
};

// ---- 車両定義 --------------------------------------------------------
// plan の形式は2種類:
//  { d0, factor }        … 正常車両。周回距離 d0[m] から PACE×factor で走行(sim-engine が展開)
//  { keyframes: [[t,d]] }… 台本車両。時刻t[s]→周回距離d[m] の折れ線(傾き=速度)
//
// 台本車両(痛点を演じる4台):
//  #3  リエゾンL2で 82km/h(22.8m/s)を t=20〜50 継続 → 速度超過+証跡
//  #5  SS内 t=100 停止 → t=110 SOS発報(自動検知より先に乗員が発報するケース)
//  #7  SS内 t=60 停止 → 30秒で停止検知 → 60秒で警告 → t=135 乗員OK発報
//  #11 リエゾンL1走行中 t=40〜160 通信途絶(山影) → 灰色表示 → 復帰時にバッファ一括同期
const CARS = [
  { no: 1,  crew: "佐々木 / 井上", plan: { d0: 13100, factor: 1.06 } },
  { no: 2,  crew: "高橋 / 村田",   plan: { d0: 12000, factor: 1.04 } },
  { no: 3,  crew: "岡本 / 藤井",   plan: { keyframes: [[0, 14056], [20, 14334], [50, 15018], [180, 16825]] } },
  { no: 4,  crew: "小林 / 山本",   plan: { d0: 10500, factor: 1.02 } },
  { no: 5,  crew: "中村 / 石田",   plan: { keyframes: [[0, 9465], [100, 11825], [180, 11825]] } },
  { no: 6,  crew: "加藤 / 森",     plan: { d0: 7300, factor: 1.00 } },
  { no: 7,  crew: "渡辺 / 清水",   plan: { keyframes: [[0, 8909], [60, 10325], [180, 10325]] } },
  { no: 8,  crew: "斎藤 / 松本",   plan: { d0: 6200, factor: 0.99 } },
  { no: 9,  crew: "山田 / 大野",   plan: { d0: 5100, factor: 0.98 } },
  { no: 10, crew: "伊藤 / 川口",   plan: { d0: 16200, factor: 0.97 } },
  { no: 11, crew: "木村 / 長谷川", plan: { d0: 3000, factor: 1.00 } },
  { no: 12, crew: "林 / 坂本",     plan: { d0: 15200, factor: 0.96 } },
  { no: 14, crew: "松井 / 原",     plan: { d0: 1800, factor: 0.95 } },
  { no: 15, crew: "田村 / 西村",   plan: { d0: 900,  factor: 0.94 } },
  { no: 16, crew: "福田 / 三浦",   plan: { d0: 100,  factor: 0.93 } },
];

// ---- 台本イベント(乗員の発報 = telemetry-proto 異常即時系) ----------
// type: "sos" | "ok" … 競技者画面のボタン操作に相当。即時 HTTP POST 1発
const SCRIPT_EVENTS = [
  { t: 110, car: 5, type: "sos" },
  { t: 135, car: 7, type: "ok" },
];

// ---- 通信途絶ウィンドウ(受信シミュレーション) -----------------------
// from〜to の間、この車両の位置は「送信されない」(端末はログをバッファ)。
// to の時点でバッファ一括同期(バッチ形式がそのまま使える。rally-mvp.md 8章)
const COMM_LOSS = [
  { car: 11, from: 40, to: 160 },
];

// ---- telemetry-proto メッセージ例(rally-mvp.md 7.1 と同一形式) ------
// 管制画面のアラート詳細に「実装時にサーバーへ届くメッセージ」として表示する
const PROTO_EXAMPLES = {
  batch: {
    v: 1, type: "batch", event: "DEMO26", car: "7",
    points: [
      { t: 1782000000000, lat: 34.91368, lon: 137.45533, spd: 17.2, hdg: 145, acc: 8 },
    ],
  },
  sos: {
    v: 1, type: "sos", event: "DEMO26", car: "5",
    t: 1782000060000, lat: 34.90340, lon: 137.51010, trigger: "manual",
  },
  ok: {
    v: 1, type: "ok", event: "DEMO26", car: "7",
    t: 1782000135000, lat: 34.91368, lon: 137.45533, trigger: "manual",
  },
  stop: {
    v: 1, type: "stop", event: "DEMO26", car: "7",
    t: 1782000090000, lat: 34.91368, lon: 137.45533, trigger: "auto", stopSec: 30,
  },
  speeding: {
    v: 1, type: "speeding", event: "DEMO26", car: "3",
    t: 1782000030000, lat: 34.93810, lon: 137.51230, trigger: "auto",
    sectionId: "L2", limitKph: 60, maxKph: 82, overSec: 30,
  },
};
