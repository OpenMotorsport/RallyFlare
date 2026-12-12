// sim-engine-after.js — 対策後モックのデモクロック・経路補間・検知判定
// (Leaflet非依存 / 依存: ss-area.js, course-data.js, scenario-data.js)
//
// 旧版のモック(区間別の制限速度を持っていた)との違いはこの2点に尽きる。
//
//  1. 区間の概念が「SSエリア内 / エリア外」の2値だけになった。
//     L1 / SS1 / L2 という区間分割も、区間ごとの制限速度も持たない。
//     判定に使う地理データは ss-area.js の粗いポリゴン1枚だけである。
//
//  2. 速度超過は「SSエリア外で 60km/h 以上が10秒継続」の絶対基準になった。
//     対策前は「その区間の制限速度 + 15km/h」で、区間データの保持が前提だった。
//
// 【重要】以下の「シミュレーション」節は、実物のGPSロガーの代役である。
// デモの車を動かすために course-data.js の座標列を使うが、これはアプリが保持する
// データではない。アプリ側(判定・表示)は位置と速度と SS_AREA しか見ない。

// ---- 検知ルール ---------------------------------------------------------
const DETECTION_RULES = {
  stopSpeedKph: 5,         // これ未満を「停止」とみなす速度
  stopSec: 30,             // 停止検知までの継続秒
  ssStopWarnSec: 60,       // SSエリア内停止: 警告強までの秒数
  ssStopCriticalSec: 120,  // SSエリア内停止: 無応答なら重大までの秒数
  outsideStopInfoSec: 180, // エリア外停止: この秒数までは情報レベル
  speedLimitKph: 60,       // エリア外の速度基準(絶対値。区間別の制限速度は持たない)
  speedOverSec: 10,        // 超過の継続秒(誤検知抑制)
  commLostSec: 60,         // 未受信表示まで
  commLostAlertSec: 180,   // 通信途絶の警告まで
};

const SimEngine = (function () {
  "use strict";

  // ====================================================================
  // シミュレーション(現実世界の代役 — アプリの保持データではない)
  // ====================================================================
  function havM(a, b) { // [lat,lon] 2点間の距離[m]
    const R = 6371000, rad = Math.PI / 180;
    const p1 = a[0] * rad, p2 = b[0] * rad;
    const dp = (b[0] - a[0]) * rad, dl = (b[1] - a[1]) * rad;
    const x = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(x));
  }

  const loopPts = [];
  [COURSE_L1, COURSE_SS, COURSE_L2].forEach(function (seg) {
    seg.forEach(function (p) {
      const last = loopPts[loopPts.length - 1];
      if (!last || last[0] !== p[0] || last[1] !== p[1]) loopPts.push(p);
    });
  });
  const cum = [0];
  for (let i = 1; i < loopPts.length; i++) cum.push(cum[i - 1] + havM(loopPts[i - 1], loopPts[i]));
  const LOOP_LEN = cum[cum.length - 1];

  function segLen(seg) {
    let s = 0;
    for (let i = 1; i < seg.length; i++) s += havM(seg[i - 1], seg[i]);
    return s;
  }
  const SIM_L1_LEN = segLen(COURSE_L1);
  const SIM_SS_LEN = segLen(COURSE_SS);

  // シミュレーション専用: 車が競技速度で走る区間かどうか。
  // アプリの判定には一切使わない。アプリは SS_AREA の内外しか見ない。
  function simInStage(d) {
    d = ((d % LOOP_LEN) + LOOP_LEN) % LOOP_LEN;
    return d >= SIM_L1_LEN && d < SIM_L1_LEN + SIM_SS_LEN;
  }

  function latLngAt(d) { // 周回距離[m] → [lat,lon]
    d = ((d % LOOP_LEN) + LOOP_LEN) % LOOP_LEN;
    let lo = 0, hi = cum.length - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] <= d) lo = mid; else hi = mid;
    }
    const span = cum[hi] - cum[lo];
    const f = span > 0 ? (d - cum[lo]) / span : 0;
    const a = loopPts[lo], b = loopPts[hi];
    return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
  }

  function expandPlan(plan) {
    if (plan.keyframes) return plan.keyframes;
    const kf = [[0, plan.d0]];
    let t = 0, d = plan.d0;
    const bounds = [SIM_L1_LEN, SIM_L1_LEN + SIM_SS_LEN, LOOP_LEN];
    while (t < DEMO.durationSec) {
      const dInLoop = ((d % LOOP_LEN) + LOOP_LEN) % LOOP_LEN;
      let to = LOOP_LEN;
      for (const b of bounds) if (b > dInLoop) { to = b; break; }
      const v = (simInStage(d) ? PACE.specialMps : PACE.liaisonMps) * plan.factor;
      const dt = (to - dInLoop) / v;
      if (t + dt >= DEMO.durationSec) {
        d += v * (DEMO.durationSec - t);
        t = DEMO.durationSec;
      } else {
        t += dt;
        d += to - dInLoop;
      }
      kf.push([t, d]);
    }
    return kf;
  }

  function planAt(kf, t) { // → { d, spdMps }
    if (t <= kf[0][0]) return { d: kf[0][1], spdMps: 0 };
    for (let i = 1; i < kf.length; i++) {
      if (t <= kf[i][0]) {
        const t0 = kf[i - 1][0], d0 = kf[i - 1][1], t1 = kf[i][0], d1 = kf[i][1];
        const v = (d1 - d0) / (t1 - t0);
        return { d: d0 + v * (t - t0), spdMps: v };
      }
    }
    return { d: kf[kf.length - 1][1], spdMps: 0 };
  }

  // ====================================================================
  // ここから先がアプリ。入力は「位置・速度・受信時刻」と SS_AREA だけ。
  // ====================================================================
  const carsRt = CARS.map(function (car) {
    const kf = expandPlan(car.plan);
    const loss = COMM_LOSS.filter(function (w) { return w.car === car.no; });
    const fixes = [];
    const offset = (car.no * 1.7) % DEMO.fixIntervalSec;
    for (let ft = offset; ft <= DEMO.durationSec; ft += DEMO.fixIntervalSec) {
      const p = planAt(kf, ft);
      let deliveredAt = ft;
      for (const w of loss) if (ft > w.from && ft < w.to) deliveredAt = w.to;
      const latlng = latLngAt(p.d);
      fixes.push({
        t: ft,
        deliveredAt: deliveredAt,
        spdKph: p.spdMps * 3.6,
        latlng: latlng,
        inSs: inSsArea(latlng), // 判定に使う区間情報はこの真偽値ひとつだけ
      });
    }
    return { car: car, kf: kf, fixes: fixes };
  });

  function zoneLabel(inSs) { return inSs ? SS_AREA.id + "内" : "SS外"; }

  function clockStr(t) {
    const s = EVENT.baseClock + Math.floor(t);
    const hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = s % 60;
    return [hh, mm, ss].map(function (n) { return String(n).padStart(2, "0"); }).join(":");
  }

  function computeStateAt(T) {
    const alerts = [];
    const cars = carsRt.map(function (rt) {
      const R = DETECTION_RULES;
      const delivered = rt.fixes.filter(function (f) { return f.deliveredAt <= T; });
      const events = SCRIPT_EVENTS.filter(function (e) { return e.car === rt.car.no && e.t <= T; });
      const last = delivered.length ? delivered[delivered.length - 1] : null;
      const home = latLngAt(planAt(rt.kf, 0).d);

      const st = {
        no: rt.car.no,
        crew: rt.car.crew,
        latlng: last ? last.latlng : home,
        spdKph: last ? last.spdKph : 0,
        inSs: last ? last.inSs : inSsArea(home),
        lastFixAgo: last ? T - last.t : T,
        status: "running", // running | stopped | stopped-ok | sos | lost
        level: 0,
        stopSec: null,
        speeding: null,
      };
      st.zone = zoneLabel(st.inSs);

      // --- 停止検知 ---
      let stopStart = null;
      for (const f of delivered) {
        if (f.spdKph < R.stopSpeedKph) {
          if (stopStart === null) stopStart = f.t;
        } else {
          stopStart = null;
        }
      }
      const okEv = events.filter(function (e) { return e.type === "ok"; }).pop();
      const sosEv = events.filter(function (e) { return e.type === "sos"; }).pop();
      const notAfter = function (alertT) {
        return (!sosEv || alertT < sosEv.t) && (!okEv || alertT < okEv.t);
      };

      if (stopStart !== null && T - stopStart >= R.stopSec) {
        st.stopSec = Math.floor(T - stopStart);
        st.status = "stopped";
        if (st.inSs) {
          st.level = 3;
          if (notAfter(stopStart + R.stopSec)) {
            alerts.push({
              t: stopStart + R.stopSec, level: "warn", carNo: st.no,
              title: "停止検知", text: SS_AREA.name + " のエリア内で停止(" + R.stopSec + "秒継続)",
              latlng: st.latlng, proto: protoStop(st),
            });
          }
          if (T - stopStart >= R.ssStopWarnSec && notAfter(stopStart + R.ssStopWarnSec)) {
            st.level = 4;
            alerts.push({
              t: stopStart + R.ssStopWarnSec, level: "warn", carNo: st.no,
              title: "停止継続", text: SS_AREA.name + " のエリア内で停止 " + R.ssStopWarnSec + "秒経過。応答なし",
              latlng: st.latlng,
            });
          }
          if (T - stopStart >= R.ssStopCriticalSec && !okEv && !sosEv) {
            st.level = 6;
            alerts.push({
              t: stopStart + R.ssStopCriticalSec, level: "critical", carNo: st.no,
              title: "停止・無応答", text: SS_AREA.name + " のエリア内で停止 " + R.ssStopCriticalSec + "秒。OK/SOSの発報なし。現地確認を検討",
              latlng: st.latlng,
            });
          }
        } else {
          st.level = 1;
          alerts.push({
            t: stopStart + R.stopSec, level: "info", carNo: st.no,
            title: "停止(SS外)", text: "SSエリア外で停止中(信号・渋滞の可能性)",
            latlng: st.latlng,
          });
          if (T - stopStart >= R.outsideStopInfoSec) {
            st.level = 3;
            alerts.push({
              t: stopStart + R.outsideStopInfoSec, level: "warn", carNo: st.no,
              title: "停止継続(SS外)", text: "SSエリア外で停止 " + R.outsideStopInfoSec + "秒超",
              latlng: st.latlng,
            });
          }
        }
      }

      // --- OK受信(停止アラートの格下げ) ---
      if (okEv && st.status === "stopped") {
        st.status = "stopped-ok";
        st.level = 2;
        alerts.push({
          t: okEv.t, level: "ok", carNo: st.no,
          title: "乗員OK受信", text: "乗員から OK 発報。車両は " + st.zone + " で停止中",
          latlng: st.latlng, proto: JSON.stringify(PROTO_EXAMPLES.ok, null, 1),
        });
      }

      // --- SOS ---
      if (sosEv) {
        st.status = "sos";
        st.level = 9;
        alerts.push({
          t: sosEv.t, level: "sos", carNo: st.no,
          title: "SOS発報", text: st.zone + " から乗員がSOSを発報",
          latlng: st.latlng, proto: JSON.stringify(PROTO_EXAMPLES.sos, null, 1),
        });
      }

      // --- 速度超過(SSエリア外で speedLimitKph 以上が speedOverSec 継続) ---
      let overStart = null, overMax = 0, overEnd = null, overSec = null;
      for (const f of delivered) {
        if (!f.inSs && f.spdKph >= R.speedLimitKph) {
          if (overStart === null) { overStart = f.t; overMax = 0; }
          overMax = Math.max(overMax, f.spdKph);
          overEnd = f.t;
        } else if (overStart !== null) {
          if (overEnd - overStart >= R.speedOverSec) { overSec = overEnd - overStart; break; }
          overStart = null;
        }
      }
      if (overStart !== null && (overEnd - overStart >= R.speedOverSec)) {
        const ongoing = overSec === null;
        const durSec = Math.floor((ongoing ? overEnd : overStart + overSec) - overStart) + DEMO.fixIntervalSec;
        st.speeding = { maxKph: Math.round(overMax), durSec: durSec, ongoing: ongoing };
        if (ongoing && st.level < 3) st.level = 3;
        alerts.push({
          t: overStart + R.speedOverSec, level: "caution", carNo: st.no,
          title: "速度超過(SS外)",
          text: "SSエリア外で最高 " + Math.round(overMax) + " km/h(基準" + R.speedLimitKph +
                ")/ 約" + durSec + "秒継続 — 証跡を記録",
          latlng: st.latlng, proto: protoSpeeding(st),
        });
      }

      // --- 通信途絶 ---
      if (st.lastFixAgo >= R.commLostSec && st.status === "running") {
        st.status = "lost";
        st.level = Math.max(st.level, 2);
        alerts.push({
          t: (T - st.lastFixAgo) + R.commLostSec, level: "info", carNo: st.no,
          title: "未受信", text: "最終受信から" + R.commLostSec + "秒以上。最終受信位置を保持(山間部の圏外の可能性)",
          latlng: st.latlng,
        });
        if (st.lastFixAgo >= R.commLostAlertSec) {
          st.level = Math.max(st.level, 3);
          alerts.push({
            t: (T - st.lastFixAgo) + R.commLostAlertSec, level: "warn", carNo: st.no,
            title: "通信途絶", text: "最終受信から" + R.commLostAlertSec + "秒超",
            latlng: st.latlng,
          });
        }
      }
      const burst = COMM_LOSS.find(function (w) { return w.car === rt.car.no && w.to <= T; });
      if (burst) {
        alerts.push({
          t: burst.to, level: "ok", carNo: st.no,
          title: "受信再開", text: "圏外中のログをバッファから一括同期(" + (burst.to - burst.from) + "秒分)",
          latlng: st.latlng,
        });
      }

      return st;
    });

    alerts.sort(function (a, b) { return b.t - a.t; });
    alerts.forEach(function (a) { a.clock = clockStr(a.t); });

    const summary = { running: 0, stopped: 0, sos: 0, lost: 0, inSs: 0 };
    cars.forEach(function (c) {
      if (c.status === "sos") summary.sos++;
      else if (c.status === "stopped" || c.status === "stopped-ok") summary.stopped++;
      else if (c.status === "lost") summary.lost++;
      else summary.running++;
      if (c.inSs) summary.inSs++;
    });

    return { t: T, clock: clockStr(T), cars: cars, alerts: alerts, summary: summary };
  }

  function protoStop(st) {
    const m = Object.assign({}, PROTO_EXAMPLES.stop);
    m.car = String(st.no);
    m.lat = Math.round(st.latlng[0] * 1e5) / 1e5;
    m.lon = Math.round(st.latlng[1] * 1e5) / 1e5;
    m.stopSec = DETECTION_RULES.stopSec;
    m.area = SS_AREA.id; // 区間IDではなくエリアID
    return JSON.stringify(m, null, 1);
  }

  // 対策前は sectionId: "L2" / limitKph: 60(区間別の制限速度)を送っていた。
  // 対策後は区間を持たないので、エリア外である事実と絶対基準だけを送る。
  function protoSpeeding(st) {
    const m = {
      v: 1, type: "speeding", event: EVENT.code, car: String(st.no),
      t: PROTO_EXAMPLES.speeding.t,
      lat: Math.round(st.latlng[0] * 1e5) / 1e5,
      lon: Math.round(st.latlng[1] * 1e5) / 1e5,
      trigger: "auto",
      zone: "outside_ss",
      thresholdKph: DETECTION_RULES.speedLimitKph,
      maxKph: st.speeding ? st.speeding.maxKph : null,
      overSec: st.speeding ? st.speeding.durSec : null,
    };
    return JSON.stringify(m, null, 1);
  }

  const clock = { t: 0, playing: true, speed: 1 };

  return {
    RULES: DETECTION_RULES,
    LOOP_LEN: LOOP_LEN,
    _carsRt: carsRt,

    latLngAt: latLngAt,
    inSsArea: inSsArea,
    clockStr: clockStr,
    // 受信済みの位置・速度の記録(アプリが保持する「時刻 → 位置・速度」)。
    // 速度グラフと「その時刻の位置を1点だけ出す」ために使う。線や点列として地図に描いてはならない。
    history: function (carNo, T) {
      const rt = carsRt.find(function (r) { return r.car.no === carNo; });
      if (!rt) return [];
      const at = T === undefined ? clock.t : T;
      return rt.fixes.filter(function (f) { return f.deliveredAt <= at; });
    },
    clock: clock,
    advance: function (realDtSec) {
      if (clock.playing) {
        clock.t += realDtSec * clock.speed;
        if (clock.t >= DEMO.durationSec) clock.t -= DEMO.durationSec;
      }
      return clock.t;
    },
    reset: function () { clock.t = 0; },
    state: function () { return computeStateAt(clock.t); },
  };
})();
