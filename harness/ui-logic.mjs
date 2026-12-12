#!/usr/bin/env node
// harness/ui-logic.mjs — 画面の純ロジック(public/lib/)のヘッドレス回帰テスト
//
// 保存先(サーバー API)はスタブ。検知そのものはここでは検査しない(実エンジン public/js/detect.js と
// オラクルの突き合わせは harness/detect-engine.mjs)。対策後モック mockup/js/sim-engine-after.js を
// 「デモ検知プロバイダ」(オラクル)として使い、画面の表示ロジック(lib/console-view.js 等)が
// 対策後モック(mockup/js/organizer-after.js)の判定と一致することを確認する。
//
// 表示の設計制約(docs/design-constraints.md)のうち、純ロジックで確かめられるものも検査する:
//  - track-model は SSエリアの Polygon と地点の Point だけ(走行ルートの線・区間別制限速度を持たない)
//  - 速度グラフのモデルに位置(lat/lon)を持ち込まない。SSエリア内の速度は描かない
//  - グラフで押した時刻の位置は、SSエリア外の記録のときだけ返す
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeReport } from "./lib/tap.mjs";
import {
  root, mock, plain, oracleAt, oracleHistory, runEngine,
  LapGeo, DETECTION_RULES, RallyCourseBuilder, demoTrackModel,
} from "./lib/scenario.mjs";

const require = createRequire(import.meta.url);
const RallyConsoleView = require(join(root, "public", "lib", "console-view.js"));
const RallyDriverView = require(join(root, "public", "lib", "driver-view.js"));
const RallyLapservStub = require(join(root, "harness", "lib", "lapserv-stub.js"));
const CB = RallyCourseBuilder;
const V = RallyConsoleView;

const r = makeReport("ui-logic");
const SS_AREA = plain(mock.SS_AREA);
const POIS = plain(mock.POIS);

// ============================================================================
// コース登録 — SSエリア(粗いポリゴン)+地点 → track-model → 検証 → コースモデル → 保存
// ============================================================================
const tm = demoTrackModel();
const course = LapGeo.buildCourse(tm);
{
  const feats = tm.features;
  r.eq(feats.map(function (f) { return f.properties.id; }), ["SS1", "SP", "SS1-S", "SS1-F"], "buildTrackModel: id = SS1 / SP / SS1-S / SS1-F");
  r.eq(feats.map(function (f) { return f.properties.kind + ":" + f.geometry.type; }),
    ["special:Polygon", "poi:Point", "poi:Point", "poi:Point"], "buildTrackModel: special=Polygon・poi=Point だけ");
  r.eq(feats.filter(function (f) { return f.properties.kind === "poi"; }).map(function (f) { return f.properties.label; }),
    ["SP", "S", "F"], "buildTrackModel: POI の label");
  const ring = feats[0].geometry.coordinates[0];
  r.eq([feats[0].geometry.coordinates.length, ring.length, plain(ring[0]) + "" === plain(ring[ring.length - 1]) + ""],
    [1, SS_AREA.polygon.length + 1, true], "buildTrackModel: リング1本・頂点14+閉じ点・閉じている");
  r.eq(ring, plain(mock.TRACK_MODEL_AREA.features[0].geometry.coordinates[0]),
    "buildTrackModel: SSエリアのリングが対策後モックの TRACK_MODEL_AREA と同じ座標");
  const json = JSON.stringify(tm);
  r.ok(!/LineString|liaison|speedLimitKph|bufferM/.test(json), "track-model に走行ルートの線・リエゾン・区間別制限速度・bufferM が無い");
  r.eq(LapGeo.validateTrackModel(tm), [], "LapGeo.validateTrackModel(tm): エラー無し(api/track.php と同じ構造判定)");
  const v = CB.validate(tm);
  r.eq([v.ok, v.errors], [true, []], "RallyCourseBuilder.validate(tm): ok・エラー無し");

  // コースモデル
  r.ok(course !== null, "LapGeo.buildCourse(tm) が null でない");
  r.eq(course.areas.map(function (a) { return [a.id, a.name, a.ring.length]; }), [["SS1", SS_AREA.name, SS_AREA.polygon.length]],
    "buildCourse: SSエリア1件(閉じ点を落とした14頂点)");
  r.eq(course.pois.map(function (p) { return p.label; }), ["SP", "S", "F"], "buildCourse: 地点3件の label");
  r.ok(!("tracker" in course) && !("sections" in course) && !("project" in course), "buildCourse: 区間・進行距離トラッカーを持たない");

  // areaAt がオラクルの inSsArea と一致(シナリオの全記録+エリア周辺の格子)
  const pts = [];
  mock.SimEngine._carsRt.forEach(function (rt) { rt.fixes.forEach(function (f) { pts.push(plain(f.latlng)); }); });
  const lats = SS_AREA.polygon.map(function (p) { return p[0]; }), lons = SS_AREA.polygon.map(function (p) { return p[1]; });
  const la0 = Math.min.apply(null, lats), la1 = Math.max.apply(null, lats), lo0 = Math.min.apply(null, lons), lo1 = Math.max.apply(null, lons);
  const N = 60, padA = (la1 - la0) * 0.2, padO = (lo1 - lo0) * 0.2;
  for (let i = 0; i <= N; i++) {
    for (let j = 0; j <= N; j++) pts.push([la0 - padA + (la1 - la0 + 2 * padA) * i / N, lo0 - padO + (lo1 - lo0 + 2 * padO) * j / N]);
  }
  let mismatch = 0, inside = 0;
  const replayCourse = LapGeo.buildCourse(plain(mock.TRACK_MODEL_AREA));
  pts.forEach(function (p) {
    const want = mock.inSsArea(p);
    const got = course.areaAt(p[0], p[1]);
    if (!!got !== want || !!replayCourse.areaAt(p[0], p[1]) !== want) mismatch++;
    if (got && got.id !== "SS1") mismatch++;
    if (want) inside++;
  });
  r.ok(mismatch === 0 && inside > 100 && inside < pts.length - 100,
    "areaAt: " + pts.length + " 点でオラクルの inSsArea と一致(内 " + inside + " 点)— 不一致 " + mismatch);

  // 編集状態との往復
  const ed = CB.fromTrackModel(tm);
  r.eq(CB.buildTrackModel({ event: tm.event, areas: ed.areas, pois: ed.pois }), tm, "fromTrackModel → buildTrackModel で同じ track-model に戻る");
  r.eq(ed.areas[0].vertices.length, SS_AREA.polygon.length, "fromTrackModel: 閉じ点を落とした頂点列");

  // 旧形式(L1/SS1/L2 の LineString)は読み込まない
  const legacy = plain(mock.TRACK_MODEL);
  r.eq([CB.fromTrackModel(legacy), LapGeo.buildCourse(legacy), CB.validate(legacy).ok], [null, null, false],
    "旧形式の track-model(LineString・liaison): fromTrackModel=null / buildCourse=null(コース未登録扱い)/ validate 不可");

  // スタブ保存
  const stub = RallyLapservStub.createLapservStub();
  r.ok(stub.saveTrack("DEMO26", "orgkey", tm).ok === true, "lapserv-stub: saveTrack(key有) -> ok:true");
  r.eq(stub.getTrack("DEMO26"), tm, "lapserv-stub: getTrack で保存した track-model が返る");
  r.ok(stub.saveTrack("DEMO26", "", tm).ok === false, "lapserv-stub: saveTrack(key無) -> ok:false");
  const rej = stub.saveTrack("DEMO26", "orgkey", legacy);
  r.ok(rej.ok === false && Array.isArray(rej.details) && rej.details.length > 0, "lapserv-stub: 旧形式は validation failed(details 付き)");
}

// ============================================================================
// コース登録 — id 付与・label・面の妥当性(構造の判定に course-builder が足す分)
// ============================================================================
{
  const sq = [[34.92, 137.50], [34.92, 137.51], [34.93, 137.51], [34.93, 137.50]];
  const t1 = CB.buildTrackModel({
    areas: [{ name: "", vertices: sq }, { id: "SS1", name: "B", vertices: sq }, { id: "SS1", name: "C", vertices: sq }],
    pois: [{ name: "スタート", label: " Start ", latlng: [34.92, 137.5] }, { id: "X", name: "", label: "", latlng: [34.93, 137.51] }],
  });
  r.eq(t1.features.map(function (f) { return f.properties.id; }), ["SS2", "SS1", "SS3", "P1", "X"],
    "buildTrackModel: 渡された一意な id は維持し、無い・重複は SS<n> / P<n> を振る");
  r.eq(t1.features.map(function (f) { return f.properties.name; }), ["SS2", "B", "C", "スタート", "X"], "buildTrackModel: name が空なら id");
  r.eq([t1.features[3].properties.label, "label" in t1.features[4].properties], ["Sta", false], "buildTrackModel: label は3文字に切り、空なら省く");
  r.ok(!("event" in t1), "buildTrackModel: event 未指定なら event を入れない");
  r.eq(CB.validate(t1).ok, true, "id を振り直した track-model は validate を通る");
  r.eq(CB.nextId("SS", ["SS1", "SS2", "SS4"]), "SS3", "nextId: 空いている最小の連番");

  const ok = SS_AREA.polygon;
  r.eq(CB.areaProblem(ok), null, "areaProblem: モックの SSエリアは問題なし");
  r.ok(/3点以上/.test(CB.areaProblem(sq.slice(0, 2))), "areaProblem: 頂点2点は不可");
  r.ok(/交差/.test(CB.areaProblem([sq[0], sq[2], sq[1], sq[3]])), "areaProblem: 蝶ネクタイ形(自己交差)は不可");
  r.ok(/小さすぎ/.test(CB.areaProblem([[34.92, 137.5], [34.92, 137.5005], [34.9205, 137.5005]])), "areaProblem: 0.01km² 未満は不可");
  const many = [];
  for (let i = 0; i < CB.MAX_VERTICES + 1; i++) {
    const a = 2 * Math.PI * i / (CB.MAX_VERTICES + 1);
    many.push([34.92 + 0.01 * Math.sin(a), 137.5 + 0.01 * Math.cos(a)]);
  }
  r.ok(/多すぎ/.test(CB.areaProblem(many)) && CB.areaProblem(many.slice(1)) === null,
    "areaProblem: 頂点 " + CB.MAX_VERTICES + " 点までは可・それを超えると不可(MAX_RING_POINTS − 1)");
  r.eq(CB.MAX_VERTICES, LapGeo.MAX_RING_POINTS - 1, "MAX_VERTICES = LapGeo.MAX_RING_POINTS − 1");

  // 構造は通るが面として不正なもの → course-builder の validate だけが落とす
  const bow = CB.buildTrackModel({ areas: [{ id: "SS1", name: "A", vertices: [sq[0], sq[2], sq[1], sq[3]] }] });
  r.ok(LapGeo.validateTrackModel(bow).length === 0 && CB.validate(bow).ok === false, "自己交差のエリア: 構造は通るが validate で不可");
  const dup = plain(tm);
  dup.features[1].properties.id = "SS1";
  r.ok(LapGeo.validateTrackModel(dup).length === 0 && CB.validate(dup).errors.some(function (e) { return /重複/.test(e); }),
    "id の重複: 構造は通るが validate で不可");
}

// ============================================================================
// 共有ベクタ(harness/vectors/track-model.json)に対する RallyCourseBuilder.validate
// ============================================================================
{
  const VEC = JSON.parse(readFileSync(join(root, "harness", "vectors", "track-model.json"), "utf8"));
  let skipped = 0;
  for (const c of VEC.cases) {
    if (c.generate) { skipped++; continue; }
    const res = CB.validate(c.input);
    r.ok(res.ok === c.expectValid, "vector " + c.id + ": validate.ok=" + res.ok + " (canonical " + c.expectValid + ")" +
      (res.ok === c.expectValid ? "" : " " + JSON.stringify(res.errors)));
    // 構造で落ちるものは、構造判定(geo.js = track.php と同じ)のエラーをそのまま返す
    if (!c.expectValid) r.eq(res.errors, LapGeo.validateTrackModel(c.input), "vector " + c.id + ": errors = LapGeo.validateTrackModel の結果");
  }
  r.note("generate ケース " + skipped + " 件は harness/track-model.mjs で検証済みのためスキップ");
}

// ============================================================================
// デモシナリオ回帰 — 管制コンソールの表示がオラクル(対策後モック)と一致すること
// ============================================================================
{
  // organizer-after.js の判定をそのまま書き写した参照
  function refBadgeKey(c) {
    if (c.status === "sos") return "sos";
    if (c.status === "stopped") return "stopped";
    if (c.status === "stopped-ok") return "stopped-ok";
    if (c.status === "lost") return "lost";
    if (c.speeding && c.speeding.ongoing) return "speeding";
    return "running";
  }
  function refRowClass(c) {
    if (c.status === "sos") return "row-sos";
    if (c.status === "stopped" || (c.speeding && c.speeding.ongoing)) return "row-warn";
    if (c.status === "lost") return "row-lost";
    return "";
  }

  const checkpoints = [0, 20, 40, 55, 65, 90, 105, 110, 115, 135, 160, 179];
  checkpoints.forEach(function (T) {
    const state = oracleAt(T);
    const refOrder = state.cars.slice()
      .sort(function (a, b) { return (b.level - a.level) || (a.no - b.no); })
      .map(function (c) { return c.no; });
    const rows = V.carRows(state);
    r.eq(rows.map(function (row) { return row.no; }), refOrder, "T=" + T + ": carRows の並び順がモック(重大度ソート)と一致");

    let rowOk = true;
    rows.forEach(function (row) {
      const c = state.cars.find(function (x) { return x.no === row.no; });
      if (row.badge.key !== refBadgeKey(c) || row.rowClass !== refRowClass(c)) rowOk = false;
      if (row.zone !== (c.inSs ? "SS1内" : "SS外")) rowOk = false;
      if (row.spd !== (c.status === "lost" ? "–" : Math.round(c.spdKph))) rowOk = false;
      if (row.stopSec !== c.stopSec || row.lastFixAgo !== Math.round(c.lastFixAgo)) rowOk = false;
      if ("sectionId" in row) rowOk = false;
    });
    r.ok(rowOk, "T=" + T + ": 全行の badge・rowClass・位置(zone)・速度・停止秒がモックと一致");

    r.eq(V.kpi(state), { running: state.summary.running, stopped: state.summary.stopped, sos: state.summary.sos, lost: state.summary.lost },
      "T=" + T + ": kpi が state.summary と一致");
    const fe = V.feedEntries(state);
    r.eq(fe.map(function (e) { return e.key; }),
      state.alerts.map(function (a) { return a.t.toFixed(1) + "|" + a.carNo + "|" + a.title; }),
      "T=" + T + ": feedEntries の並び順(新しい順)がモックと一致");
    r.ok(fe.every(function (e, i) { return e.t === state.alerts[i].t && !("clock" in e) && e.span === null; }),
      "T=" + T + ": feedEntries は t を持ち clock を持たない(速度超過の kind が無いモックの alert は span=null)");
    r.eq(V.sosCars(state), state.cars.filter(function (c) { return c.status === "sos"; }).map(function (c) { return c.no; }),
      "T=" + T + ": sosCars がモックと一致");
  });

  // シナリオ固有チェックポイント(台本車両)
  let state = oracleAt(115);
  r.ok(V.sosCars(state).indexOf(5) !== -1, "T=115: sosCars に #5 を含む(t=110 SOS発報)");
  r.eq(V.kpi(state).sos, 1, "T=115: kpi.sos === 1");

  state = oracleAt(140);
  let row = V.carRows(state).find(function (x) { return x.no === 7; });
  r.eq([row.badge.key, row.zone], ["stopped-ok", "SS1内"], "T=140: #7 は 停止・OK / SS1内(t=135 OK発報)");
  r.eq(V.selectedPanel(state, 7), {
    no: 7, status: V.statusLabel("stopped-ok"), speed: "0 km/h", zone: "SS1内",
    fix: Math.round(state.cars.find(function (c) { return c.no === 7; }).lastFixAgo) + " 秒前",
    stop: V.fmtSec(state.cars.find(function (c) { return c.no === 7; }).stopSec),
  }, "T=140: selectedPanel(#7)");
  r.eq(V.selectedPanel(state, "7"), V.selectedPanel(state, 7), "selectedPanel: 車番は文字列でも数値でも同じ車両");
  r.eq([V.selectedPanel(state, null), V.selectedPanel(state, 999)], [null, null], "selectedPanel: 未選択・該当なしは null");

  state = oracleAt(45);
  row = V.carRows(state).find(function (x) { return x.no === 3; });
  r.eq([row.badge.key, row.zone], ["speeding", "SS外"], "T=45: #3 は 速度超過 / SS外(t=20-50)");
  r.eq(V.selectedPanel(state, 3).status, "走行(速度超過中)", "T=45: selectedPanel(#3) の状態に(速度超過中)");

  state = oracleAt(100);
  row = V.carRows(state).find(function (x) { return x.no === 11; });
  r.eq([row.badge.key, row.spd], ["lost", "–"], "T=100: #11 は 未受信・速度欄は –(通信途絶 t=40-160)");
  r.eq(V.selectedPanel(state, 11).speed, "– (未受信)", "T=100: selectedPanel(#11) の速度は – (未受信)");
}

// ============================================================================
// 実エンジンの state でも同じ表示になること(console.html は detect.js の state を表示する)
// ============================================================================
{
  const checkpoints = [20, 40, 55, 65, 90, 105, 110, 115, 135, 160, 179, 180];
  const got = {};
  runEngine(course, function (T, st) { if (checkpoints.indexOf(T) !== -1) got[T] = st; });
  checkpoints.forEach(function (T) {
    const o = oracleAt(T), e = got[T];
    const proj = function (st) {
      return V.carRows(st).map(function (x) { return [String(x.no), x.badge.key, x.rowClass, x.zone, x.spd, x.stopSec]; });
    };
    r.eq(proj(e), proj(o), "T=" + T + ": 実エンジンの state の carRows(並び・バッジ・位置・速度・停止秒)がオラクルと一致");
    r.eq(V.sosCars(e), V.sosCars(o).map(String), "T=" + T + ": 実エンジンの sosCars がオラクルと一致");
  });
  const fe = V.feedEntries(got[180]);
  const sp = fe.filter(function (x) { return x.span; });
  r.eq(sp.map(function (x) { return [x.carNo, x.title, Math.round(x.span.from), Math.round(x.span.to)]; }),
    [["3", "速度超過(SS外)", 20100, 45100]], "実エンジン: 速度超過アラートだけが span{from,to}(ms)を持つ");
  r.ok(fe.every(function (x) { return typeof x.t === "number" && !("clock" in x); }), "実エンジン: feedEntries は t(ms)を持ち clock を持たない");
  r.eq(V.carRows({ cars: [{ no: "1", level: 0, status: "running", spdKph: 0, lastFixAgo: 0, stopSec: null }], alerts: [], summary: {} })[0].zone,
    "–", "carRows: zone が無い車両は –");
}

// ============================================================================
// sortCars 回帰 — 同一 level 内での非数値ゼッケン混在時の並び順
// ============================================================================
// 車両番号(no)は算用数字だけとは限らない — public/api/lib/validate.php の valid_car が許容する
// 英数字ゼッケン "8A" 等。(a.no - b.no) は非数値では NaN になり sort が不定順になるため、
// localeCompare(numeric:true) を使う必要がある。
{
  const nos = ["12", "X1", "8", "8A", "3"];
  const cars = nos.map(function (no) {
    return { no: no, level: 1, status: "running", spdKph: 0, zone: "SS外", lastFixAgo: 0, stopSec: null };
  });
  const state = { cars: cars, alerts: [], summary: { running: cars.length, stopped: 0, sos: 0, lost: 0 } };
  const expectedOrder = nos.slice().sort(function (a, b) {
    return String(a).localeCompare(String(b), undefined, { numeric: true });
  });
  r.eq(V.carRows(state).map(function (row) { return row.no; }), expectedOrder,
    "sortCars: 同一levelでの非数値ゼッケン混在の並び順が localeCompare(numeric:true) と一致");
}

// sortCars 回帰 — "0" と "00" のように numeric では同値になるゼッケンの順序が入力順に依らず決まる
// (同順位は文字列長 → 文字列順。数字だけのゼッケンでは entry-list.js の compareCarNo と同じ並び)
{
  const RallyEntryList = require(join(root, "public", "lib", "entry-list.js"));
  const rows = function (nos) {
    const cars = nos.map(function (no) {
      return { no: no, level: 1, status: "running", spdKph: 0, zone: "SS外", lastFixAgo: 0, stopSec: null };
    });
    return V.carRows({ cars: cars, alerts: [], summary: {} }).map(function (row) { return row.no; });
  };
  const want = ["0", "00", "000", "1", "01", "2", "10", "010"];
  r.eq(rows(["010", "00", "10", "1", "000", "2", "0", "01"]), want, "sortCars: \"0\" < \"00\" < \"000\"・\"1\" < \"01\"(同値は文字列長順)");
  r.eq(rows(want.slice().reverse()), want, "sortCars: 同値ゼッケンの順序が入力順に依らない");
  r.eq(want.slice().reverse().sort(RallyEntryList.compareCarNo), want, "sortCars: 数字だけのゼッケンでは compareCarNo と同じ並び");
}

// ============================================================================
// 小物(fmtSec・speedingSpan・poiTone)
// ============================================================================
{
  r.eq([0, 59, 60, 125, 3600].map(V.fmtSec), ["0秒", "59秒", "1:00", "2:05", "60:00"], "fmtSec");
  r.eq(V.speedingSpan({ kind: "speeding", from: 1000, to: 5000 }), { from: 1000, to: 5000 }, "speedingSpan: 速度超過は {from,to}");
  r.eq([V.speedingSpan({ title: "停止検知" }), V.speedingSpan({ kind: "speeding" }), V.speedingSpan(null)], [null, null, null],
    "speedingSpan: 速度超過以外・from/to 欠落・null は null");
  r.eq(["S", "F", "SP", "X", "●"].map(V.poiTone), ["ss", "ss", "base", "", ""], "poiTone: S/F=ss・SP=base・他は無色");
}

// ============================================================================
// 速度グラフ(地図の外)のモデル化
// ============================================================================
{
  const C = V.CHART;
  r.eq(plain(C), { width: 320, height: 124, x0: 30, x1: 312, y0: 8, y1: 96, winSec: 120, maxKph: 100 },
    "CHART: 対策後モック(organizer-after.js の CH)と同じ座標系");

  // 時間窓
  r.eq(V.chartWindow(60000, null), { t0: -60000, t1: 60000, pinned: false }, "chartWindow: span なしは直近120秒に追従");
  r.eq(V.chartWindow(999999, { from: 20100, to: 45100 }), { t0: 20100 - (120000 - 25000) / 2, t1: 20100 - (120000 - 25000) / 2 + 120000, pinned: true },
    "chartWindow: 速度超過 25 秒 → 120秒窓の中央に固定(現在時刻に依らない)");
  r.eq(V.chartWindow(0, { from: 0, to: 200000 }), { t0: -25000, t1: 225000, pinned: true }, "chartWindow: 120秒を超える超過は ×1.25 に広げる");

  // 記録間隔
  const h3 = oracleHistory(3, 180);
  const mk = function (ts, o) {
    return ts.map(function (t) { return Object.assign({ t: t * 1000, lat: 34.9, lon: 137.5, spdKph: 50, inSs: false }, o || {}); });
  };
  r.eq([V.stepSec(h3), V.stepSec([]), V.stepSec(mk([0, 1, 2, 3])), V.stepSec(mk([0, 60, 120]))], [5, 5, 1, 30],
    "stepSec: シナリオ=5秒・記録なし=5・1秒間隔=1・60秒間隔は30に抑える");

  // #3 の速度超過に固定した窓
  const span = { from: 20100, to: 45100 };
  const win3 = V.chartWindow(180000, span);
  const m3 = V.chartModel(h3, win3, DETECTION_RULES.speedLimitKph);
  // #3 は SS フィニッシュ直後の一般道から出る。粗いエリアの代償で t=0.1/5.1 の2記録は SSエリア内扱い
  r.eq(h3.filter(function (f) { return f.inSs; }).map(function (f) { return Math.round(f.t); }), [100, 5100], "#3 の SSエリア内の記録は最初の2件だけ");
  r.eq([m3.bands.length, m3.runs.length, m3.hasOutside, m3.step], [1, 1, true, 5],
    "chartModel(#3 速度超過の窓): 冒頭の SS帯1本+エリア外の線1本");
  r.eq([m3.limitKph, m3.limitY, m3.yTicks.map(function (y) { return y.kph; })], [60, C.y1 - 0.6 * (C.y1 - C.y0), [0, 60, 100]],
    "chartModel: 基準線 60km/h の位置と縦目盛り");
  r.ok(m3.runs[0].some(function (p) { return p.spdKph >= 60 && p.y <= m3.limitY; }), "chartModel(#3): 基準を超えた点が基準線より上に来る");
  r.eq(m3.count, h3.filter(function (f) { return f.t >= win3.t0 && f.t <= win3.t1; }).length, "chartModel: count = 窓内の記録数");
  r.ok(m3.ticks.length > 0 && m3.ticks.every(function (k) { return k.t >= win3.t0 && k.t <= win3.t1 && k.x >= C.x0 && k.x <= C.x1; }),
    "chartModel: 目盛りは窓内・プロット域内");
  r.ok(m3.runs.every(function (run) {
    return run.every(function (p) { return Object.keys(p).sort().join() === "spdKph,t,x,y"; });
  }) && !/"lat|"lon|latlng/.test(JSON.stringify(m3)), "chartModel: グラフのモデルに位置(lat/lon)を持ち込まない");

  // 追従窓で、モックのグラフと同じ記録が描かれること(シナリオに受信の切れ目は無い)
  // モック: 窓内の SSエリア外の記録を折れ線にし、SSエリア内は帯にする
  let same = true, sawBand = false, sawBoth = false;
  mock.SimEngine._carsRt.forEach(function (rt) {
    [60, 120, 180].forEach(function (T) {
      const h = oracleHistory(rt.car.no, T);
      const w = V.chartWindow(T * 1000, null);
      const m = V.chartModel(h, w, 60);
      const drawn = [].concat.apply([], m.runs).filter(function (p) { return p.t >= w.t0 && p.t <= w.t1; }).map(function (p) { return p.t; });
      const want = h.filter(function (f) { return !f.inSs && f.t >= w.t0 && f.t <= w.t1; }).map(function (f) { return f.t; });
      if (JSON.stringify(drawn) !== JSON.stringify(want)) same = false;
      // 折れ線は SSエリア内の記録をまたがない
      const ssTimes = h.filter(function (f) { return f.inSs; }).map(function (f) { return f.t; });
      m.runs.forEach(function (run) {
        for (let i = 1; i < run.length; i++) {
          if (ssTimes.some(function (t) { return t > run[i - 1].t && t < run[i].t; })) same = false;
        }
      });
      const inWin = h.filter(function (f) { return f.t >= w.t0 && f.t <= w.t1; });
      if (inWin.some(function (f) { return f.inSs; })) {
        if (!m.bands.length) same = false; else sawBand = true;
        if (inWin.some(function (f) { return !f.inSs; })) sawBoth = true;
      } else if (m.bands.length) same = false;
    });
  });
  r.ok(same && sawBand && sawBoth, "chartModel(全車 T=60/120/180 の追従窓): 描く点 = 窓内の SSエリア外の記録(モックと同じ)・SS内は帯・折れ線は SS をまたがない");

  // #7 は T=62 以降 SSエリア内で停止 → 速度は描かず、帯が窓の左端から最後の記録(+間隔の半分)まで
  const h7 = oracleHistory(7, 180);
  const m7 = V.chartModel(h7, V.chartWindow(180000, null), 60);
  r.eq([m7.runs.length, m7.hasOutside, m7.bands.length, m7.bands[0].x, (m7.bands[0].x + m7.bands[0].w).toFixed(3)],
    [0, false, 1, C.x0, m7.xOf(h7[h7.length - 1].t + 2500).toFixed(3)], "chartModel(#7 SS内停止): 速度の線なし・SS帯1本");

  // 受信の切れ目・速度不明で線を切る
  const gap = V.chartModel(mk([0, 5, 10, 60, 65]), { t0: 0, t1: 120000 }, 60);
  r.eq(gap.runs.map(function (x) { return x.length; }), [3, 2], "chartModel: 受信の切れ目(max(3×間隔,10秒)超)で線を切る");
  const nul = V.chartModel(mk([0, 5, 10]).concat(mk([15], { spdKph: null })).concat(mk([20, 25])), { t0: 0, t1: 120000 }, 60);
  r.eq(nul.runs.map(function (x) { return x.length; }), [3, 2], "chartModel: 速度不明(null)の記録で線を切る");
  const ssMid = V.chartModel(mk([0, 5]).concat(mk([10, 15], { inSs: true, spdKph: 140 })).concat(mk([20])), { t0: 0, t1: 120000 }, 60);
  r.eq([ssMid.runs.map(function (x) { return x.length; }), ssMid.bands.length,
        ssMid.runs.some(function (x) { return x.some(function (p) { return p.spdKph === 140; }); })],
    [[2, 1], 1, false], "chartModel: SSエリア内の記録は速度を描かず帯にし、前後の線を切る");

  // グラフ上の横位置 → 時刻
  const w = { t0: 1000, t1: 121000 };
  r.eq([V.timeAtX(C.x0, w), V.timeAtX(C.x1, w), V.timeAtX((C.x0 + C.x1) / 2, w), V.timeAtX(C.x0 - 4, w), V.timeAtX(C.x1 + 4, w)],
    [1000, 121000, 61000, 1000, 121000], "timeAtX: 両端・中央・端から4以内は端に寄せる");
  r.eq([V.timeAtX(C.x0 - 5, w), V.timeAtX(C.x1 + 5, w)], [null, null], "timeAtX: プロット域の外は null");

  // 押した時刻の記録(地図に1点だけ出すかどうか)
  let pickOk = true, sawOk = false, sawSs = false;
  mock.SimEngine._carsRt.forEach(function (rt) {
    const h = oracleHistory(rt.car.no, 180);
    h.forEach(function (f) {
      const p = V.pickRecord(h, f.t + 400);
      if (p.rec !== f || p.reason !== (f.inSs ? "ss" : "ok")) pickOk = false;
      if (p.reason === "ok") sawOk = true; else sawSs = true;
    });
    // 細かく押していっても、SSエリア内の記録で "ok" を返さない
    for (let t = 0; t <= 180000; t += 250) {
      const p = V.pickRecord(h, t);
      if (p.reason === "ok" && p.rec.inSs) pickOk = false;
      if (p.reason === "none" && p.rec !== null) pickOk = false;
    }
  });
  r.ok(pickOk && sawOk && sawSs, "pickRecord: 最寄りの記録を返し、SSエリア内なら ss(位置を出さない)・外なら ok");
  const last = h3[h3.length - 1];
  r.eq([V.pickRecord(h3, last.t + 3700).reason, V.pickRecord(h3, last.t + 3800).reason, V.pickRecord(h3, h3[0].t - 4000).reason, V.pickRecord([], 0).reason],
    ["ok", "none", "none", "none"], "pickRecord: 記録間隔の3/4(3.75秒)を超えて離れた時刻は none");
}

// ============================================================================
// driver-view — エリアチップ・速度警告
// ============================================================================
{
  const D = RallyDriverView;
  r.eq(D.zoneChip(null, false), { text: "コース未登録(位置は送信されています)", cls: "" }, "zoneChip: コース未登録");
  r.eq(D.zoneChip(null, true), { text: "SSエリア外 · 60 km/h 以上は管制に記録", cls: "" }, "zoneChip: SSエリア外");
  const ssPt = mock.SimEngine.history(7, 180).pop().latlng;
  r.eq(D.zoneChip(course.areaAt(ssPt[0], ssPt[1]), true), { text: SS_AREA.name + " · SSエリア内", cls: "ss" },
    "zoneChip: course.areaAt の結果(SSエリア内)をそのまま渡せる");
  r.ok(!("sectionChip" in D), "driver-view: 旧 sectionChip は無い");

  const L = DETECTION_RULES.speedLimitKph;
  const sw = function (o) { return D.speedWarning(Object.assign({ hasCourse: true, inSs: false }, o)).level; };
  r.eq([sw({ kph: L }), sw({ kph: L - 0.1 }), sw({ kph: L - 5 }), sw({ kph: L - 5.1 })], [2, 1, 1, 0],
    "speedWarning: エリア外は 60km/h(= detect.js の speedLimitKph)以上で level2・55以上で level1");
  r.eq([sw({ kph: 140, inSs: true }), sw({ kph: 90, hasCourse: false }), sw({ kph: null })], [0, 0, 0],
    "speedWarning: SSエリア内・コース未登録・速度不明では速度警告を出さない");
  r.eq([sw({ kph: 0, stopSince: 0, now: 11000 }), sw({ kph: 0, stopSince: 0, now: 10000 }), sw({ kph: 0, stopSince: 0, now: 11000, sosActive: true })],
    [1, 0, 0], "speedWarning: 10秒超の停止で level1・ちょうど10秒は出さない・SOS発報中は出さない");
  r.eq(sw({ kph: 70, stopSince: 0, now: 60000 }), 2, "speedWarning: 速度超過は停止警告より優先");

  // OK 送信の表示: 届く前に「送信済み」と言わない
  const sending = D.okNotice({ state: "sending", pressedAt: "10:00:00" });
  const sent = D.okNotice({ state: "sent", pressedAt: "10:00:00", sentAt: "10:00:01" });
  const blocked = D.okNotice({ state: "blocked", pressedAt: "10:00:00" });
  r.eq([sending.cls, sending.title, sending.autoClose], ["sending", "OK 送信中", false], "okNotice: 送信中は自動で閉じない");
  r.ok(!/送信済み|届きました/.test(sending.title + sending.detail + sending.line) && /まだ/.test(sending.line),
    "okNotice: 送信中の文言に「送信済み」「届きました」を含めない");
  r.eq([sent.cls, sent.title, sent.autoClose, sent.line], ["sent", "OK 送信済み", true, "✓ OK 送信済み(10:00:01 到達)"], "okNotice: 送信済み(到達時刻つき)");
  r.ok(/SOS/.test(D.okNotice({ state: "sent", afterSos: true }).detail) && !/SOS/.test(sent.detail), "okNotice: SOS 後の OK だけ SOS 解除に触れる");
  r.eq([blocked.cls, blocked.autoClose, /参加URLが無効/.test(blocked.detail)], ["blocked", false, true], "okNotice: 参加URLが無効なら送れないと伝える");
  r.eq(D.okNotice({}).cls, "sending", "okNotice: 状態不明は安全側(送信中=まだ届いていない)");
}

// ============================================================================
// console-view — 表示範囲ボタン(コース全体 / 各 SS エリア / 全車)
// ============================================================================
{
  const V = RallyConsoleView;
  const two = {
    areas: [{ id: "ss1", name: "SS1", ring: [[35, 137], [35, 137.1], [35.1, 137.1]] },
            { id: "ss2", name: "SS2", ring: [[36, 138], [36, 138.1], [36.1, 138.1]] }],
    pois: [{ label: "SP", name: "サービスパーク", latlng: [34.9, 137.5] }],
  };
  const t = V.viewTargets(two, [{ no: "1", latlng: [35.05, 137.05] }, { no: "2", latlng: null }]);
  r.eq(t.map(function (x) { return x.key + "|" + x.label; }), ["all|コース全体", "area:ss1|SS1", "area:ss2|SS2", "cars|全車"],
    "viewTargets: コース全体 → 各 SS エリア(登録順)→ 全車");
  r.eq([t[0].points.length, t[1].points, t[2].points.length, t[3].points], [7, two.areas[0].ring, 3, [[35.05, 137.05]]],
    "viewTargets: 全体は全エリア+地点、エリアはそのリングだけ、全車は位置のある車だけ");
  r.ok(t[1].points !== two.areas[0].ring, "viewTargets: リングの配列を使い回さない");
  r.eq(V.viewTargets(null, []).map(function (x) { return [x.key, x.points.length]; }), [["cars", 0]],
    "viewTargets: コース未登録は「全車」だけ(車がいなければ points は空)");
  r.eq(V.viewTargets(course, []).map(function (x) { return x.key; }).slice(0, 2), ["all", "area:" + course.areas[0].id],
    "viewTargets: 180秒シナリオのコースでも同じ並び");
}

// ============================================================================
// basemap — 背景地図の定義・切り替え・読み込み失敗時の自動切り替え
// ============================================================================
{
  const B = require(join(root, "public", "lib", "basemap.js"));
  r.eq(B.LAYERS.map(function (l) { return l.id; }), ["osm", "gsi"], "basemap: 既定は OSM、予備は地理院");
  r.ok(B.LAYERS.every(function (l) { return /^https:\/\//.test(l.url) && /<a href="https:/.test(l.options.attribution); }),
    "basemap: 全レイヤーが HTTPS で、出典表記にリンクがある");
  r.eq(B.LAYERS[1].options.minZoom, 9, "basemap: 地理院タイルはズーム9以上だけ(5〜8 は追加の出典表記が要る)");
  r.eq([B.pick("gsi").id, B.pick("osm").id, B.pick(null).id, B.pick("nope").id], ["gsi", "osm", "osm", "osm"], "basemap: pick は不明な保存値を既定に戻す");
  r.eq([B.fallbackOf("osm").id, B.fallbackOf("gsi").id], ["gsi", "osm"], "basemap: fallbackOf");

  const w = B.makeErrorWatch(3);
  r.eq([w.error(), w.error(), w.error(), w.error()], [false, false, true, false], "basemap: 1枚も読めず limit 回失敗で1回だけ true");
  const w2 = B.makeErrorWatch(2);
  w2.error(); w2.load();
  r.eq([w2.error(), w2.error(), w2.error()], [false, false, false], "basemap: 1枚でも読めたレイヤーは切り替えない");

  // Leaflet の代役で mount を通す
  function fakeLeaflet() {
    const made = [];
    return {
      made: made, control: null,
      tileLayer: function (url, options) {
        const h = {};
        const layer = { url: url, options: options, on: function (ev, fn) { h[ev] = fn; return layer; }, fire: function (ev) { h[ev](); } };
        made.push(layer);
        return layer;
      },
      controlFactory: null,
    };
  }
  function fakeMap() {
    const h = {};
    return { layers: [], addLayer: function (l) { this.layers.push(l); }, removeLayer: function (l) { this.layers = this.layers.filter(function (x) { return x !== l; }); },
      on: function (ev, fn) { h[ev] = fn; }, fire: function (ev, e) { h[ev](e); } };
  }
  function run(saved) {
    const L = fakeLeaflet(), map = fakeMap(), store = { v: saved, getItem: function () { return this.v; }, setItem: function (k, v) { this.v = v; } };
    const notes = [];
    L.control = { layers: function (named) {
      L.named = named;
      // 本物と同じく、addTo の中で _checkDisabledLayers が呼ばれる。差し替え前の実装が呼ばれたら記録する
      const ctl = { _checkDisabledLayers: function () { L.disabledCheckRan = true; }, addTo: function () { ctl._checkDisabledLayers(); L.added = true; } };
      return ctl;
    } };
    const bm = B.mount(L, map, { storage: store, notify: function (m) { notes.push(m); } });
    return { L: L, map: map, store: store, notes: notes, bm: bm };
  }
  const a = run(null);
  r.eq([a.bm.current(), a.map.layers.length, Object.keys(a.L.named)], ["osm", 1, ["OpenStreetMap", "地理院地図"]], "basemap.mount: 既定は OSM を1枚だけ出し、コントロールに2つ並べる");
  r.eq([a.L.added, !!a.L.disabledCheckRan], [true, false],
    "basemap.mount: ズームが minZoom 未満でも選択肢を無効化させない(全国表示から地理院地図を選べる)");
  for (let i = 0; i < B.ERROR_LIMIT - 1; i++) a.L.made[0].fire("tileerror");
  r.eq(a.bm.current(), "osm", "basemap.mount: limit 未満の失敗では切り替えない");
  a.L.made[0].fire("tileerror");
  r.eq([a.bm.current(), a.map.layers.length, a.map.layers[0] === a.L.made[1], a.notes.length, a.store.v],
    ["gsi", 1, true, 1, null], "basemap.mount: OSM が読めなければ地理院へ自動で切り替え、通知し、保存はしない");
  for (let i = 0; i < B.ERROR_LIMIT * 2; i++) a.L.made[1].fire("tileerror");
  r.eq([a.bm.current(), a.notes.length], ["gsi", 1], "basemap.mount: 予備も読めないとき(圏外)は行ったり来たりしない");

  const b = run("gsi");
  r.eq(b.bm.current(), "gsi", "basemap.mount: 保存した選択で始める");
  b.map.fire("baselayerchange", { layer: b.L.made[0] });
  r.eq([b.bm.current(), b.store.v], ["osm", "osm"], "basemap.mount: コントロールでの手動切り替えは保存する");

  const c = run(null);
  c.L.made[0].fire("tileload");
  for (let i = 0; i < B.ERROR_LIMIT * 2; i++) c.L.made[0].fire("tileerror");
  r.eq(c.bm.current(), "osm", "basemap.mount: 一部のタイルだけ失敗しても切り替えない");
}

// ============================================================================
// なめらか表示 — 少し前の位置を、届いている記録の間を直線でつないで出す
// ============================================================================
{
  const H = function (sec, lat, skew, recvLag) { return { t: sec * 1000 + (skew || 0), lat: lat, lon: 137, r: sec * 1000 + (recvLag === undefined ? 500 : recvLag) }; };
  const hist = [H(0, 35.000), H(2, 35.002), H(4, 35.004), H(6, 35.006)];
  const near = function (p, lat) { return p !== null && Math.abs(p[0] - lat) < 1e-9 && p[1] === 137; };
  r.eq([V.SMOOTH_DELAY_MIN_MS, V.SMOOTH_DELAY_MS], [3000, 16000], "smoothPosition: 遅延は 3〜16秒(省略時は上限の16秒)");
  r.eq(V.smoothPosition([], 1000), null, "smoothPosition: 記録なしは null");
  r.ok(near(V.smoothPosition(hist, 3500 + 16000), 35.003), "smoothPosition: 16秒前の時刻を、前後の記録の間で直線補間");
  r.ok(near(V.smoothPosition(hist, 60000), 35.006), "smoothPosition: 記録より先の時刻は最新の位置(先へは延ばさない)");
  r.ok(near(V.smoothPosition(hist, 0), 35.000), "smoothPosition: 記録より前の時刻は最初の位置");
  r.ok(near(V.smoothPosition(hist, 3500, 0), 35.003), "smoothPosition: 遅延は引数で変えられる");
  const skewed = hist.map(function (h) { return { t: h.t + 3600000, lat: h.lat, lon: h.lon, r: h.r }; });
  r.ok(near(V.smoothPosition(skewed, 3500 + 16000), 35.003), "smoothPosition: 端末時計が1時間ずれていても同じ位置(受信時刻で合わせる)");
  const gap = [H(0, 35.000), H(100, 35.100), H(102, 35.102)];
  r.ok(near(V.smoothPosition(gap, 50500 + 16000), 35.000), "smoothPosition: 30秒以上空いた区間は直線でつながず、手前の位置のまま");
  const noR = hist.map(function (h) { return { t: h.t, lat: h.lat, lon: h.lon }; });
  r.ok(near(V.smoothPosition(noR, 3000 + 16000), 35.003), "smoothPosition: 受信時刻が無い記録は時計のずれ 0 として扱う");

  // 車ごとの遅延の目標値: 届き方(間隔+到着の遅れ)+取得間隔1秒+余裕1秒を 3〜16秒に収める
  const SKEW = 3600000; // 端末時計が1時間ずれていても同じ結果
  // SSエリア内の逐次送信: 1.5秒毎の点が 0.3秒後に届く
  const live = [];
  for (let i = 0; i <= 40; i++) live.push({ t: i * 1500 + SKEW, lat: 35, lon: 137, r: i * 1500 + 300 });
  const liveNow = 40 * 1500 + 300 + 500;
  r.eq(V.smoothDelayTarget(live, liveNow), 3500, "smoothDelayTarget: 逐次送信(1.5秒毎・すぐ届く)は 1.5+0+1+1 = 3.5秒");
  // 10秒バッチ: 1.5秒毎の点を10秒毎にまとめて送る(送信時刻 10,20,30… の 0.3秒後に届く)
  const batch = [];
  for (let i = 0; i <= 26; i++) { const t = i * 1500; batch.push({ t: t + SKEW, lat: 35, lon: 137, r: (Math.floor(t / 10000) + 1) * 10000 + 300 }); }
  const bNow = 40300 + 500;
  const bWant = V.smoothDelayTarget(batch, bNow);
  r.ok(bWant >= 12000 && bWant <= 14000, "smoothDelayTarget: 10秒バッチは十数秒(" + bWant + " ms)");
  r.eq(V.smoothDelayTarget(batch, bNow, { pollMs: 0 }), bWant - 1000, "smoothDelayTarget: 取得間隔は引数で変えられる(リプレイは 0)");
  r.eq(V.smoothDelayTarget(batch, bNow + 60000), null, "smoothDelayTarget: 直近20秒に届いた記録が無ければ null(今の遅延を保つ)");
  r.eq(V.smoothDelayTarget(batch, 20300), V.smoothDelayTarget(batch.filter(function (h) { return h.r <= 20300; }), 20300),
    "smoothDelayTarget: 表示時刻より後に届いた記録は数えない(リプレイ)");
  const late = live.map(function (h, i) { return i === 40 ? { t: h.t, lat: h.lat, lon: h.lon, r: h.r + 60000 } : h; });
  r.eq(V.smoothDelayTarget(late, late[40].r), 16000, "smoothDelayTarget: ひどく遅れて届いた車は上限(16秒)");
  const tight = live.map(function (h) { return { t: h.t, lat: h.lat, lon: h.lon, r: h.r }; });
  tight.forEach(function (h, i) { h.t = i * 200 + SKEW; h.r = i * 200 + 50; });
  r.eq(V.smoothDelayTarget(tight, 40 * 200 + 100), 3000, "smoothDelayTarget: 下限は3秒");
  r.eq([V.smoothDelayTarget([], 0), V.smoothDelayTarget(noR, 6000)], [null, null], "smoothDelayTarget: 記録なし・受信時刻なしは null");
  const gapHist = [{ t: 0, lat: 35, lon: 137, r: 300 }, { t: 60000, lat: 35, lon: 137, r: 60300 }];
  r.eq(V.smoothDelayTarget(gapHist, 60500), 3000, "smoothDelayTarget: 30秒超の間隔(補間しない区間)は数えない");

  // 遅延の変え方: 表示時刻1秒あたり 0.5秒まで。表示時刻(= 現在 − 遅延)は逆戻りしない
  r.eq([V.nextSmoothDelay(null, 4000, 0), V.nextSmoothDelay(null, null, 0)], [4000, 16000], "nextSmoothDelay: 初回は目標値(不明なら上限)");
  r.eq([V.nextSmoothDelay(16000, 4000, 1000), V.nextSmoothDelay(4000, 13000, 1000), V.nextSmoothDelay(4200, 4000, 1000)],
    [15500, 4500, 4000], "nextSmoothDelay: 1秒で ±0.5秒まで近づけ、目標を越えない");
  r.eq(V.nextSmoothDelay(9000, null, 1000), 9000, "nextSmoothDelay: 目標が分からない間は今の遅延を保つ");
  r.eq([V.nextSmoothDelay(16000, 4000, -1000), V.nextSmoothDelay(16000, 4000, 6000)], [4000, 4000],
    "nextSmoothDelay: 巻き戻し・5秒超の空き(シーク等)は目標へ直接合わせる");
  {
    let d = 16000, prevShown = -Infinity, back = false;
    for (let now = 100000; now <= 160000; now += 100) {
      d = V.nextSmoothDelay(d, now < 130000 ? 3000 : 16000, 100);
      if (now - d < prevShown) back = true;
      prevShown = now - d;
    }
    r.ok(!back && d === 16000, "nextSmoothDelay: 16秒→3秒→16秒と目標が変わっても表示時刻は逆戻りしない");
  }
}

// ============================================================================
// driver-view — 位置の送信タイミング(SSエリア内は逐次、最短1秒間隔)
// ============================================================================
{
  const D = RallyDriverView;
  const base = { inSs: true, queueLen: 1, sending: false, blocked: false, lastFailed: false, now: 10000, lastAttemptAt: 8000 };
  const go = function (o) { return D.sendNow(Object.assign({}, base, o)); };
  r.eq(D.SEND_MIN_GAP_MS, 1000, "sendNow: 最短間隔は1秒");
  r.eq([go({}), go({ lastAttemptAt: null }), go({ lastAttemptAt: 9000 }), go({ lastAttemptAt: 9001 })], [true, true, true, false],
    "sendNow: SSエリア内は送る。直前の送信開始から1秒未満は送らない");
  r.eq([go({ inSs: false }), go({ queueLen: 0 }), go({ sending: true }), go({ blocked: true }), go({ lastFailed: true })],
    [false, false, false, false, false], "sendNow: SSエリア外・未送信なし・送信中・送信停止(403)・直前が失敗(10秒タイマーの再送に任せる)は送らない");
  r.eq(go({ lastAttemptAt: 9500, minGapMs: 500 }), true, "sendNow: 最短間隔は引数で変えられる");
  r.eq(D.sendNow(), false, "sendNow: 引数なしは送らない");
}

// ============================================================================
// 配信物の版: 各画面の js / css 参照の ?v= が sw.js の VERSION の番号と一致(古い HTTP キャッシュとの混在を防ぐ)
// ============================================================================
{
  const { readdirSync } = await import("node:fs");
  const ver = /const VERSION = "rally-console-v(\d+)"/.exec(readFileSync(join(root, "public", "sw.js"), "utf8"))[1];
  const bad = [];
  let count = 0;
  readdirSync(join(root, "public")).filter(function (f) { return f.endsWith(".html"); }).forEach(function (f) {
    const html = readFileSync(join(root, "public", f), "utf8");
    const re = /(?:src|href)="((?:js|lib|vendor|css)\/[^"]+)"/g;
    let m;
    while ((m = re.exec(html))) { count++; if (!m[1].endsWith("?v=" + ver)) bad.push(f + ": " + m[1]); }
  });
  r.ok(count >= 20, "配信物の版: 各画面の js / css 参照を検査できている(" + count + " 件)");
  r.eq(bad, [], "配信物の版: すべての参照が ?v=" + ver + "(sw.js の VERSION と同じ番号)");
}

process.exit(r.done().ok ? 0 : 1);
