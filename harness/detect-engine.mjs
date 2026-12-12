#!/usr/bin/env node
// harness/detect-engine.mjs — 実検知エンジン(public/js/detect.js)を対策後モックのオラクルと突き合わせる
//
// オラクル = mockup/js/sim-engine-after.js(180秒シナリオ。harness/lib/scenario.mjs が vm で読み込む)。
// 実エンジンにはシナリオの記録を受信時刻順に ingestPoint / ingestEvent し、毎秒 evaluate(now) する
// (管制コンソールと同じ使い方)。各時刻で車両の状態とアラートの (車番, 題名, 発火時刻) を比べる。
//
// 作りが違うために原理的に一致しない点は、緩めた箇所ごとに理由と許容幅を書いてある:
//  (a) オラクルは各時刻の状態を受信済みの記録から毎回作り直す(条件が消えたアラートも消える)。
//      実エンジンはアラートを累積する。→ 実エンジンのアラート集合は「その時刻までにオラクルに
//      一度でも現れたアラートの和集合」と一致することを検査する。
//  (b) lastFixAgo の基準: オラクルは測位時刻(fix.t)、実エンジンは受信時刻(received)。
//      端末時計のずれに影響されないための実エンジンの設計。→ 実エンジンは T − 受信時刻、
//      オラクルは T − 測位時刻 であることをそれぞれ検査する(圏外のバッファ一括同期の直後だけ差が出る)。
//  (c) 速度超過の継続秒の数え方: オラクルは「最後の超過記録 − 最初の超過記録 + 記録間隔(5秒)」、
//      実エンジンは「最後 − 最初」。→ 本文の継続秒は記録間隔1つ分(5秒)までの差を許す。最高速度は一致させる。
//  (d) 本文の言い回しが違うアラート(未受信・通信途絶・受信再開)は題名・レベル・発火時刻だけ比べる。
//      オラクルは「圏外中のログをバッファから一括同期(120秒分)」のように台本の知識を使うが、
//      実エンジンはそれを知り得ない。
import { makeReport } from "./lib/tap.mjs";
import {
  root, mock, plain, oracleAt, oracleHistory, runEngine,
  LapGeo, LapDetect, DETECTION_RULES, demoTrackModel,
} from "./lib/scenario.mjs";

const r = makeReport("detect-engine");
const course = LapGeo.buildCourse(demoTrackModel());
const STEP = mock.DEMO.fixIntervalSec;
const SAME_TEXT = ["停止検知", "停止継続", "停止・無応答", "停止(SS外)", "停止継続(SS外)", "SOS発報", "乗員OK受信"];

function akey(carNo, title, tSec) { return String(carNo) + "|" + title + "|" + tSec.toFixed(1); }
function overOf(text) {
  const m = /最高 (\d+) km\/h.*約(\d+)秒継続/.exec(text || "");
  return m ? { maxKph: Number(m[1]), sec: Number(m[2]) } : null;
}

// ============================================================================
// しきい値がオラクルと同じであること(ルールは detect.js / sim-engine-after.js / ruleset.json の3か所)
// ============================================================================
r.eq(plain(DETECTION_RULES), plain(mock.DETECTION_RULES), "DETECTION_RULES が sim-engine-after.js と一致");
r.ok(course && course.areas.length === 1 && course.pois.length === 3, "デモの track-model から course(SSエリア1・地点3)を構築");

// ============================================================================
// 180秒シナリオ — 毎秒の状態とアラート
// ============================================================================
{
  const union = new Map(); // akey -> オラクルのアラート(T 以前に一度でも出たもの)
  const firstSeen = new Map();
  const bad = { cars: [], ago: [], alerts: [], level: [], text: [] };
  let finalDet = null;

  finalDet = runEngine(course, function (T, st) {
    const o = oracleAt(T);
    o.alerts.forEach(function (a) {
      const k = akey(a.carNo, a.title, a.t);
      if (!union.has(k)) { union.set(k, plain(a)); firstSeen.set(k, T); }
    });
    // 全車に最初の記録が届くまで(最大オフセット 3.8秒)は、実エンジンの車両一覧が揃わない
    if (T < STEP) return;

    // ---- 車両の状態 ----
    if (st.cars.length !== o.cars.length) bad.cars.push("T=" + T + " 台数 " + st.cars.length + "/" + o.cars.length);
    o.cars.forEach(function (oc) {
      const ec = st.cars.find(function (c) { return c.no === String(oc.no); });
      if (!ec) { bad.cars.push("T=" + T + " #" + oc.no + " が無い"); return; }
      ["status", "level", "zone", "inSs", "stopSec"].forEach(function (k) {
        if (oc[k] !== ec[k]) bad.cars.push("T=" + T + " #" + oc.no + "." + k + " oracle=" + oc[k] + " engine=" + ec[k]);
      });
      if (Math.round(oc.spdKph) !== Math.round(ec.spdKph)) bad.cars.push("T=" + T + " #" + oc.no + " 速度");
      const os = oc.speeding && oc.speeding.ongoing ? oc.speeding.maxKph : null;
      const es = ec.speeding && ec.speeding.ongoing ? ec.speeding.maxKph : null;
      if (os !== es) bad.cars.push("T=" + T + " #" + oc.no + " 速度超過継続中 oracle=" + os + " engine=" + es);
      if ((ec.area ? ec.area.id : null) !== (oc.inSs ? mock.SS_AREA.id : null)) bad.cars.push("T=" + T + " #" + oc.no + " area");
      // (b) lastFixAgo の基準の違い
      const last = mock.SimEngine.history(oc.no, T).pop();
      if (Math.abs(ec.lastFixAgo - (T - last.deliveredAt)) > 1e-6 || Math.abs(oc.lastFixAgo - (T - last.t)) > 1e-6) {
        bad.ago.push("T=" + T + " #" + oc.no + " engine=" + ec.lastFixAgo + " oracle=" + oc.lastFixAgo);
      }
    });
    r.eq(plain(st.summary), { running: o.summary.running, stopped: o.summary.stopped, sos: o.summary.sos, lost: o.summary.lost },
      "T=" + T + ": summary がオラクルと一致");

    // ---- アラート (a) ----
    const ek = new Map();
    st.alerts.forEach(function (a) { ek.set(akey(a.carNo, a.title, a.t / 1000), a); });
    const extra = [...ek.keys()].filter(function (k) { return !union.has(k); });
    const missing = [...union.keys()].filter(function (k) { return !ek.has(k); });
    if (extra.length || missing.length) bad.alerts.push("T=" + T + " 実エンジンのみ=" + extra.join(",") + " オラクルのみ=" + missing.join(","));
    ek.forEach(function (a, k) {
      const oa = union.get(k);
      if (!oa) return;
      if (a.level !== oa.level) bad.level.push("T=" + T + " " + k + " level " + a.level + "/" + oa.level);
      if (SAME_TEXT.indexOf(a.title) !== -1 && a.text !== oa.text) bad.text.push("T=" + T + " " + k + " 「" + a.text + "」/「" + oa.text + "」");
    });
  });

  r.eq(bad.cars, [], "毎秒(T=5〜180): 全車の status/level/zone/inSs/area/stopSec/速度/速度超過継続中 がオラクルと一致");
  r.eq(bad.ago, [], "毎秒: lastFixAgo は実エンジン=T−受信時刻 / オラクル=T−測位時刻 (b)");
  r.eq(bad.alerts, [], "毎秒: 実エンジンのアラート集合(車番|題名|発火時刻)= オラクルに出たアラートの和集合 (a)");
  r.eq(bad.level, [], "毎秒: 同じアラートのレベルが一致");
  r.eq(bad.text, [], "毎秒: 言い回しが共通のアラート(" + SAME_TEXT.join("・") + ")の本文が一致");

  // 発火が出た時刻 = オラクルに初めて現れた時刻(遅れて出ていないこと)
  const fired = new Map();
  runEngine(course, function (T, st) {
    st.alerts.forEach(function (a) {
      const k = akey(a.carNo, a.title, a.t / 1000);
      if (!fired.has(k)) fired.set(k, T);
    });
  });
  const late = [...firstSeen.keys()].filter(function (k) { return fired.get(k) !== firstSeen.get(k); })
    .map(function (k) { return k + " engine@" + fired.get(k) + " oracle@" + firstSeen.get(k); });
  r.eq(late, [], "各アラートが実エンジンに現れた時刻(毎秒評価)がオラクルと同じ");

  // シナリオの台本どおりのアラートが揃っていること(和集合が空でないことの裏付け)
  r.eq([...union.keys()].sort(), [
    "11|受信再開|160.0", "11|未受信|98.7", "3|速度超過(SS外)|30.1", "5|SOS発報|110.0",
    "7|乗員OK受信|135.0", "7|停止継続|121.9", "7|停止検知|91.9",
  ].sort(), "シナリオ全体のアラート = 台本どおりの7件(#3 速度超過・#5 SOS・#7 停止→OK・#11 通信途絶→再開)");

  // ---- 速度超過の証跡 (c) ----
  const fin = finalDet.evaluate(mock.DEMO.durationSec * 1000);
  const sp = fin.alerts.filter(function (a) { return a.kind === "speeding"; });
  r.eq(sp.length, 1, "速度超過アラートは #3 の1件だけ(SSエリア内を 85km/h 前後で走る車は出ない)");
  const o50 = oracleAt(60).alerts.find(function (a) { return a.title === "速度超過(SS外)"; });
  if (sp[0] && o50) {
    const a = sp[0];
    r.eq([a.carNo, a.level, (a.from / 1000).toFixed(1), (a.to / 1000).toFixed(1)], ["3", "caution", "20.1", "45.1"],
      "#3 速度超過: from=最初の超過記録 20.1s / to=最後の超過記録 45.1s(速度グラフの時間窓に使う)");
    const e = overOf(a.text), o = overOf(o50.text);
    r.ok(e && o && e.maxKph === o.maxKph, "#3 速度超過: 最高速度がオラクルと一致(" + (e && e.maxKph) + "/" + (o && o.maxKph) + ")");
    r.ok(e && o && Math.abs(e.sec - o.sec) <= STEP, "#3 速度超過: 継続秒の差は記録間隔(" + STEP + "秒)以内 (c) — engine " + (e && e.sec) + " / oracle " + (o && o.sec));
    const proto = JSON.parse(a.proto);
    r.eq([proto.zone, proto.thresholdKph, proto.maxKph], ["outside_ss", 60, e && e.maxKph], "#3 速度超過の proto: zone=outside_ss・基準60・最高速度");
    r.ok(!("sectionId" in proto) && !("limitKph" in proto), "#3 速度超過の proto に区間ID・区間別制限速度が無い");
  }

  // ---- 速度グラフ用の記録 ----
  const hist = finalDet.history("3");
  const ohist = oracleHistory(3, mock.DEMO.durationSec);
  r.eq(hist.map(function (f) { return [f.t.toFixed(0), f.inSs, Math.round(f.spdKph)]; }),
    ohist.map(function (f) { return [f.t.toFixed(0), f.inSs, Math.round(f.spdKph)]; }),
    "history('3') の時刻・SS内外・速度がオラクルの記録と一致");
  let inSsAll = true;
  mock.SimEngine._carsRt.forEach(function (rt) {
    const h = finalDet.history(String(rt.car.no));
    const oh = oracleHistory(rt.car.no, mock.DEMO.durationSec);
    if (h.length !== oh.length || h.some(function (f, i) { return f.inSs !== oh[i].inSs; })) inSsAll = false;
  });
  r.ok(inSsAll, "全車の history の inSs(LapGeo.areaAt)がオラクルの inSsArea と一致");
  r.eq(finalDet.history(999), [], "history(未知の車番) は空配列");
}

// ============================================================================
// 取り込みが5秒ポーリングでも結果は同じ(console.html は5秒ごとに取り込み、毎秒 evaluate)
// ============================================================================
{
  let last = null;
  runEngine(course, function (T, st) { last = st; }, { pollSec: 5 });
  const o = oracleAt(mock.DEMO.durationSec);
  const union = new Set();
  for (let T = 0; T <= mock.DEMO.durationSec; T++) {
    oracleAt(T).alerts.forEach(function (a) { union.add(akey(a.carNo, a.title, a.t)); });
  }
  r.eq(last.alerts.map(function (a) { return akey(a.carNo, a.title, a.t / 1000); }).sort(), [...union].sort(),
    "5秒ポーリング: T=180 のアラート集合が毎秒取り込みと同じ");
  r.eq(o.cars.map(function (c) { return [String(c.no), c.status, c.level]; }),
    o.cars.map(function (c) { const e = last.cars.find(function (x) { return x.no === String(c.no); }); return [e.no, e.status, e.level]; }),
    "5秒ポーリング: T=180 の全車 status/level がオラクルと一致");
}

// ============================================================================
// コース未登録(createDetector(null)): SS の内外が分からないので速度監視をしない
// ============================================================================
{
  let s140 = null, fin = null;
  const det = runEngine(null, function (T, st) { if (T === 140) s140 = st; fin = st; });
  r.ok(!fin.alerts.some(function (a) { return a.kind === "speeding"; }), "コース未登録: 速度超過アラートを出さない(#3 82km/h でも)");
  r.ok(fin.cars.every(function (c) { return c.zone === "コース未登録" && c.inSs === false && c.area === null && !c.speeding; }),
    "コース未登録: 全車 zone=コース未登録・inSs=false・area=null・速度超過なし");
  const c7 = s140.cars.find(function (c) { return c.no === "7"; });
  r.eq([c7.status, c7.level], ["stopped-ok", 2], "コース未登録: #7 は T=140 で 停止(OK)");
  const a7 = fin.alerts.filter(function (a) { return a.carNo === "7"; }).map(function (a) { return [a.title, a.level, a.text]; });
  r.eq(a7, [["乗員OK受信", "ok", "乗員から OK 発報。車両は コース未登録 で停止中"],
            ["停止(SS外)", "info", "停止中(コース未登録)"]],
    "コース未登録: #7 の停止はエリア外と同じ弱い扱い(info)で、SS内の段階エスカレーションをしない");
  r.ok(det.history("3").every(function (f) { return f.inSs === false; }), "コース未登録: history の inSs はすべて false");
}

// ============================================================================
// しきい値の境界(シナリオに出てこないルールを、合成した記録で直接確かめる)
// ============================================================================
{
  const RU = DETECTION_RULES;
  const ssPt = mock.SimEngine.history(7, 180).pop().latlng;  // #7 の停止位置(SSエリア内)
  const outPt = plain(mock.POIS).find(function (p) { return p.id === "SP"; }).latlng; // サービスパーク(エリア外)
  r.ok(!!course.areaAt(ssPt[0], ssPt[1]) && !course.areaAt(outPt[0], outPt[1]), "合成用の地点: #7 停止位置=SSエリア内 / SP=エリア外");

  // 1秒間隔で kph を流し、各秒で evaluate。返り値は {firstAlertSec, det}
  function drive(pt, kph, secs, title) {
    const det = LapDetect.createDetector(course);
    let first = null;
    for (let s = 0; s <= secs; s++) {
      det.ingestPoint("X", { t: s * 1000, lat: pt[0], lon: pt[1], spdMps: kph / 3.6, received: s * 1000 });
      const st = det.evaluate(s * 1000);
      if (first === null && st.alerts.some(function (a) { return a.title === title; })) first = s;
    }
    return { first: first, det: det };
  }
  r.eq(drive(outPt, RU.speedLimitKph, 30, "速度超過(SS外)").first, RU.speedOverSec, "エリア外 60km/h ちょうど: 10秒継続で速度超過(9秒では出ない)");
  r.eq(drive(outPt, RU.speedLimitKph - 0.5, 30, "速度超過(SS外)").first, null, "エリア外 59.5km/h: 速度超過は出ない");
  const inSs = drive(ssPt, 140, 60, "速度超過(SS外)");
  r.eq(inSs.first, null, "SSエリア内 140km/h を60秒: 速度超過は出ない(SS内は速度監視の対象外)");
  r.ok(inSs.det.evaluate(60000).cars[0].speeding === null, "SSエリア内 140km/h: speeding=null");

  // 停止のエスカレーション(応答なし)
  function stopAt(pt, secs) {
    const det = LapDetect.createDetector(course);
    const seen = [];
    for (let s = 0; s <= secs; s++) {
      det.ingestPoint("X", { t: s * 1000, lat: pt[0], lon: pt[1], spdMps: 0, received: s * 1000 });
      det.evaluate(s * 1000).alerts.forEach(function (a) {
        const k = a.title + "@" + Math.round(a.t / 1000) + ":" + a.level;
        if (seen.indexOf(k) === -1) seen.push(k);
      });
    }
    return { seen: seen, det: det };
  }
  const ss = stopAt(ssPt, RU.ssStopCriticalSec + 5);
  r.eq(ss.seen, ["停止検知@30:warn", "停止継続@60:warn", "停止・無応答@120:critical"],
    "SSエリア内停止(応答なし): 30秒 警告 → 60秒 停止継続 → 120秒 重大");
  r.eq(ss.det.evaluate((RU.ssStopCriticalSec + 5) * 1000).cars[0].level, 6, "SSエリア内停止・無応答: level 6");
  const out = stopAt(outPt, RU.outsideStopInfoSec + 5);
  r.eq(out.seen, ["停止(SS外)@30:info", "停止継続(SS外)@180:warn"], "エリア外停止: 30秒 情報 → 180秒 警告");

  // 通信途絶 → 受信再開
  {
    const det = LapDetect.createDetector(course);
    det.ingestPoint("X", { t: 0, lat: outPt[0], lon: outPt[1], spdMps: 14, received: 0 });
    const s59 = det.evaluate(59000), s60 = det.evaluate(60000), s180 = det.evaluate(180000);
    r.eq([s59.cars[0].status, s60.cars[0].status], ["running", "lost"], "通信途絶: 最終受信から60秒で 未受信(59秒は走行のまま)");
    r.eq(s180.alerts.map(function (a) { return a.title + ":" + a.level; }), ["通信途絶:warn", "未受信:info"], "通信途絶: 180秒で警告");
    det.ingestPoint("X", { t: 181000, lat: outPt[0], lon: outPt[1], spdMps: 14, received: 181000 });
    const s181 = det.evaluate(181000);
    r.eq([s181.cars[0].status, s181.alerts[0].title], ["running", "受信再開"], "受信再開: 状態が走行に戻り、受信再開を記録");
  }
}

// ============================================================================
// リプレイ(public/lib/replay.js)— 受信時刻の順に実検知エンジンへ流し直す。全期間の速度超過一覧と CSV
// ============================================================================
{
  const { createRequire } = await import("node:module");
  const { join } = await import("node:path");
  const RP = createRequire(import.meta.url)(join(root, "public", "lib", "replay.js"));
  const course = LapGeo.buildCourse(demoTrackModel());
  const sp = course.pois.filter(function (p) { return p.label === "SP"; })[0].latlng; // サービスパーク = SSエリア外
  r.ok(course.areaAt(sp[0], sp[1]) === null, "replay: テスト地点(SP)は SSエリア外");
  const make = function (opts) { return LapDetect.createDetector(course, opts); };
  const T0 = 1800000000000;
  const pt = function (id, car, sec, recvSec, mps) { return [id, car, T0 + sec * 1000, sp[0], sp[1], mps, 5, T0 + recvSec * 1000]; };

  // #1 が 0〜19秒に 90km/h(SS外)。0〜11秒の分は 12.5秒に、12〜19秒の分は 21秒にまとめて届く
  const points = [];
  for (let i = 0; i < 20; i++) points.push(pt(i + 1, "1", i, i < 12 ? 12.5 : 21, 25));
  const events = [[1, "00", T0 + 30000, "sos", sp[0], sp[1], null, T0 + 30500], [2, "00", T0 + 40000, "ok", sp[0], sp[1], null, T0 + 40500]];
  const tl = RP.buildTimeline(points.slice().reverse(), events.slice().reverse());
  r.eq([tl.length, tl[0].id, tl[11].id, tl[12].id, tl[20].kind, tl[21].id], [22, 1, 12, 13, "e", 2], "replay.buildTimeline: 受信時刻 → 点/イベント → id の順");
  r.eq(RP.range(tl), { t0: T0 + 12500, t1: T0 + 40500 }, "replay.range: 受信時刻の最初と最後");
  r.eq(RP.range([]), null, "replay.range: 空は null");

  const player = RP.createPlayer(make, tl);
  const at = function (sec) { return player.seek(T0 + sec * 1000).evaluate(T0 + sec * 1000); };
  r.eq([at(5).cars.length, at(5).alerts.length], [0, 0], "replay: まだ何も届いていない時刻は空(未来の位置を見せない)");
  const s13 = at(13);
  r.eq([s13.cars.length, s13.alerts.length, s13.alerts[0].kind, s13.alerts[0].to - T0], [1, 1, "speeding", 11000],
    "replay: 最初のまとまりが届いた時点では、超過は 11秒目まで");
  r.eq(at(22).alerts[0].to - T0, 19000, "replay: 先へ進むと差分だけ流れて超過が伸びる");
  r.eq(at(31).summary.sos, 1, "replay: SOS を受信した時刻以降は SOS");
  r.eq([at(13).alerts.length, at(13).alerts[0].to - T0, at(13).summary.sos], [1, 11000, 0], "replay: 巻き戻すと作り直して、その時刻の状態に戻る");
  // ライブ相当(1秒毎に evaluate しながら受信順に流す)と一致すること
  const liveLike = function (timeline, endMs) {
    const d = make();
    let i = 0;
    for (let t = timeline[0].at; t <= endMs; t += 1000) {
      while (i < timeline.length && timeline[i].at <= t) RP.feedItem(d, timeline[i++]);
      d.evaluate(t);
    }
    return d.evaluate(endMs);
  };
  r.eq(JSON.stringify(at(41)), JSON.stringify(liveLike(tl, T0 + 41000)), "replay: 末尾まで進めた状態は、ライブ相当の流し方と一致");

  // 時間経過で出るアラート: 途中で始まって終わったものも、一気に末尾へ飛んで残る
  {
    const rows = [];
    let id = 1;
    for (let s = 0; s <= 100; s += 5) rows.push(pt(id++, "9", s, s, 10));      // 走行
    for (let s = 400; s <= 500; s += 5) rows.push(pt(id++, "9", s, s, 10));    // 300秒の無受信のあと再開
    for (let s = 505; s <= 800; s += 5) rows.push(pt(id++, "9", s, s, 0));     // SS外で停止
    for (let s = 805; s <= 900; s += 5) rows.push(pt(id++, "9", s, s, 10));    // 走行再開
    const tl2 = RP.buildTimeline(rows, []);
    const end = T0 + 900000;
    const jumped = RP.createPlayer(make, tl2).seek(end).evaluate(end);
    const titles = jumped.alerts.map(function (a) { return a.title; }).reverse();
    r.eq(titles, ["未受信", "通信途絶", "受信再開", "停止(SS外)", "停止継続(SS外)"], "replay: 一気に末尾へ飛んでも、途中の未受信・通信途絶・停止が残る");
    r.eq(JSON.stringify(jumped), JSON.stringify(liveLike(tl2, end)), "replay: その結果はライブ相当の流し方と一致");
  }

  const list = RP.scanSpeeding(make, tl);
  r.eq(list.map(function (x) { return [x.carNo, x.from - T0, x.to - T0, x.overSec, x.maxKph, x.at - T0]; }), [["1", 0, 19000, 19, 90, 21000]],
    "replay.scanSpeeding: 開始・終了・継続・最高速度と、最後の点が届いた時刻");
  r.eq([list[0].lat, list[0].lon], [sp[0], sp[1]], "replay.scanSpeeding: 検知地点(文字で出す用)");
  r.eq(player.seek(list[0].at).evaluate(list[0].at).alerts[0].to, list[0].to, "replay.scanSpeeding: at へ飛ぶと、その超過が最後まで入った状態になる");

  // フィードの上限(300件)を超えても一覧は全件を拾う
  const many = [];
  for (let c = 0; c < 320; c++) for (let i = 0; i <= 10; i++) many.push(pt(c * 100 + i + 1, "C" + c, c * 20 + i, c * 20 + 11, 20));
  const tlMany = RP.buildTimeline(many, []);
  const full = make();
  tlMany.forEach(function (it) { RP.feedItem(full, it); });
  r.eq([RP.scanSpeeding(make, tlMany).length, full.evaluate(T0).alerts.length], [320, 300], "replay.scanSpeeding: フィードは300件までだが、一覧は 320件すべて");
  r.eq(RP.scanSpeeding(function (o) { return LapDetect.createDetector(null, o); }, tl).length, 0, "replay.scanSpeeding: コース未登録なら速度超過は無い");

  const csv = RP.speedingCsv([{ carNo: "00", from: 1000, to: 2000, overSec: 12, maxKph: 75, lat: 35.1, lon: 137.2, at: 0 }],
    { fmtTime: function (ms) { return "T" + ms; }, limitKph: 60 });
  r.eq(csv.split("\r\n"), ["ゼッケン,開始時刻,終了時刻,継続秒,最高速度(km/h),基準(km/h),区分,検知地点の緯度,検知地点の経度",
    '"=""00""",T1000,T2000,12,75,60,SSエリア外,35.1,137.2', ""], "replay.speedingCsv: ヘッダ+1行(ゼッケン 00 が数値化されない形)・CRLF");

  r.eq(RP.appendRows(tl, [pt(99, "2", 50, 50, 1)], []), false, "replay.appendRows: 後ろに足すだけなら並べ直さない");
  r.eq([RP.appendRows(tl, [pt(98, "2", 1, 1, 1)], []), tl[0].id, tl.length], [true, 98, 24], "replay.appendRows: 古い受信時刻が来たら並べ直して true");
  r.eq(RP.appendRows(tl, [], []), false, "replay.appendRows: 空は何もしない");

  const rng = { t0: 0, t1: 10000 };
  r.eq([RP.advance(1000, 250, 10, rng, true), RP.advance(9000, 250, 10, rng, true), RP.advance(1000, 250, 10, rng, false)],
    [{ cursor: 3500, playing: true }, { cursor: 10000, playing: false }, { cursor: 1000, playing: false }], "replay.advance: 倍速で進み、末尾で止まる");
}

process.exit(r.done().ok ? 0 : 1);
