// console-view.js — 管制コンソールの表示投影(状態→表示用データの純粋変換)
//
// 判定の手本は対策後モック(mockup/js/organizer-after.js)。状態文言・並び順・バッジ・行クラス・
// KPI・アラートフィード・SOS対象車両の抽出、選択中パネル、速度グラフのモデル化を
// DOM/Leaflet から切り離して置く(harness/ui-logic.mjs で検証)。
// 検知そのものは行わない(js/detect.js が生成した state = {cars, alerts, summary} と
// history(no) を受け取って表示用に変換するだけ。docs/screens.md「やらないこと」)。
//
// 【守ること】(docs/design-constraints.md 条件2・4・6)
//  - 状態・速度・電波は地図の外に文字で出す。ここで作る値は一覧・パネル・グラフ用であり、
//    地図のピンに状態を持たせるためには使わない
//  - 位置の記録(history)は速度グラフと「押した時刻の1点」を引くためだけに使う。
//    線や点列として地図に描く材料をここで作らない

const RallyConsoleView = (function () {
  "use strict";

  const STATUS_LABEL = {
    running: "走行", stopped: "停止", "stopped-ok": "停止・OK",
    sos: "SOS", lost: "未受信",
  };
  function statusLabel(status) { return STATUS_LABEL[status]; }

  function fmtSec(s) {
    const m = Math.floor(s / 60), r = Math.floor(s % 60);
    return m > 0 ? m + ":" + String(r).padStart(2, "0") : r + "秒";
  }

  // 重大度降順→ゼッケン番号昇順(ゼッケンは "8A" のような英数字もあるので numeric localeCompare)。
  // numeric では "0" と "00" が同順位になるので、同順位は文字列長 → 文字列順で決める(entry-list.js の compareCarNo と同じ)。
  function sortCars(cars) {
    return cars.slice().sort(function (a, b) {
      const x = String(a.no), y = String(b.no);
      return (b.level - a.level) || x.localeCompare(y, undefined, { numeric: true }) ||
        (x.length - y.length) || (x < y ? -1 : x > y ? 1 : 0);
    });
  }

  function badge(car) {
    if (car.status === "sos") return { key: "sos", label: "SOS" };
    if (car.status === "stopped") return { key: "stopped", label: "停止" };
    if (car.status === "stopped-ok") return { key: "stopped-ok", label: "停止・OK" };
    if (car.status === "lost") return { key: "lost", label: "未受信" };
    if (car.speeding && car.speeding.ongoing) return { key: "speeding", label: "速度超過" };
    return { key: "running", label: "走行" };
  }

  function rowClass(car) {
    if (car.status === "sos") return "row-sos";
    if (car.status === "stopped" || (car.speeding && car.speeding.ongoing)) return "row-warn";
    if (car.status === "lost") return "row-lost";
    return "";
  }

  // 一覧の1行分。zone は detect.js の文字表現("SS1内" / "SS外" / "コース未登録")
  function carRows(state) {
    return sortCars(state.cars).map(function (c) {
      return {
        no: c.no,
        badge: badge(c),
        rowClass: rowClass(c),
        spd: c.status === "lost" ? "–" : Math.round(c.spdKph),
        zone: c.zone || "–",
        lastFixAgo: Math.round(c.lastFixAgo),
        stopSec: c.stopSec,
      };
    });
  }

  // 選択中の車両パネル(地図の吹き出しの代わり)。該当車両が無ければ null
  function selectedPanel(state, no) {
    if (no === null || no === undefined) return null;
    const c = state.cars.find(function (x) { return String(x.no) === String(no); });
    if (!c) return null;
    return {
      no: c.no,
      status: STATUS_LABEL[c.status] + (c.speeding && c.speeding.ongoing ? "(速度超過中)" : ""),
      speed: c.status === "lost" ? "– (未受信)" : Math.round(c.spdKph) + " km/h",
      zone: c.zone || "–",
      fix: isFinite(c.lastFixAgo) ? Math.round(c.lastFixAgo) + " 秒前" : "–",
      stop: c.stopSec !== null && c.stopSec !== undefined ? fmtSec(c.stopSec) : "–",
    };
  }

  function kpi(state) {
    return {
      running: state.summary.running,
      stopped: state.summary.stopped,
      sos: state.summary.sos,
      lost: state.summary.lost,
    };
  }

  const LV_ICON = { sos: "🆘", critical: "🔴", warn: "🟡", caution: "🟠", info: "ℹ️", ok: "✅" };

  function alertKey(a) { return a.t.toFixed(1) + "|" + a.carNo + "|" + a.title; }

  // 速度超過アラートの「証跡の時間帯」。速度グラフの時間窓をここへ固定するのに使う
  function speedingSpan(a) {
    if (!a || a.kind !== "speeding" || typeof a.from !== "number" || typeof a.to !== "number") return null;
    return { from: a.from, to: a.to };
  }

  // state.alerts は検知側で新しい順にソート済み。並び順はそのまま使う。
  // 時刻は a.t(ms)だけを持つ(表示用の整形は画面側の clockStr)。
  function feedEntries(state) {
    return state.alerts.map(function (a) {
      return {
        key: alertKey(a),
        t: a.t,
        level: a.level,
        icon: LV_ICON[a.level] || "",
        carNo: a.carNo,
        title: a.title,
        text: a.text,
        proto: a.proto || "",
        hasProto: !!a.proto,
        latlng: a.latlng || null,
        span: speedingSpan(a),
      };
    });
  }

  function sosCars(state) {
    return state.cars.filter(function (c) { return c.status === "sos"; }).map(function (c) { return c.no; });
  }

  // POI バッジの色調。固定地点の見分けやすさのためで、車両の状態とは無関係
  function poiTone(label) {
    if (label === "S" || label === "F") return "ss";
    if (label === "SP") return "base";
    return "";
  }

  // ---- 速度グラフ(地図の外) ---------------------------------------------------
  // SVG の viewBox 座標系。横軸=時刻、縦軸=速度(0〜maxKph)
  const CHART = { width: 320, height: 124, x0: 30, x1: 312, y0: 8, y1: 96, winSec: 120, maxKph: 100 };
  const TICK_STEPS_SEC = [10, 15, 30, 60, 120, 300, 600, 1800, 3600];

  /**
   * 時間窓 { t0, t1, pinned }(ms)。
   *   span なし: 直近 winSec 秒を現在時刻に追従
   *   span あり: 速度超過の from〜to が収まる位置に固定(足りなければ窓を広げる)
   */
  function chartWindow(nowMs, span) {
    if (span) {
      const len = Math.max(0, span.to - span.from);
      const win = Math.max(CHART.winSec * 1000, len * 1.25);
      const t0 = span.from - (win - len) / 2;
      return { t0: t0, t1: t0 + win, pinned: true };
    }
    return { t0: nowMs - CHART.winSec * 1000, t1: nowMs, pinned: false };
  }

  // 記録の間隔[秒](直近の中央値)。受信の切れ目と SS 帯の幅の見積もりに使う
  function stepSec(hist) {
    const d = [];
    for (let i = Math.max(1, hist.length - 40); i < hist.length; i++) {
      const dt = (hist[i].t - hist[i - 1].t) / 1000;
      if (dt > 0) d.push(dt);
    }
    if (!d.length) return 5;
    d.sort(function (a, b) { return a - b; });
    return Math.min(30, Math.max(1, d[Math.floor(d.length / 2)]));
  }

  /**
   * history(no) と時間窓 → 描画用モデル。
   *   ticks: 目盛り [{t, x, label}](label=true は時刻を添える目盛り)
   *   bands: SSエリア内だった時間帯 [{x, w}](速度は出さず「対象外」とだけ示す)
   *   runs:  SSエリア外の連続区間 [[{t, x, y, spdKph}]](SS・受信の切れ目・速度不明で切る)
   *   limitY / yTicks / hasOutside(窓内にエリア外の速度が1点でもあるか)/ count(窓内の記録数)
   */
  function chartModel(hist, win, limitKph) {
    const C = CHART;
    const step = stepSec(hist), stepMs = step * 1000;
    const gapMs = Math.max(step * 3, 10) * 1000;
    const W = win.t1 - win.t0;
    const xOf = function (t) { return C.x0 + (t - win.t0) / W * (C.x1 - C.x0); };
    const yOf = function (k) { return C.y1 - Math.min(Math.max(k, 0), C.maxKph) / C.maxKph * (C.y1 - C.y0); };
    const recs = hist.filter(function (f) { return f.t >= win.t0 - gapMs && f.t <= win.t1 + gapMs; });

    const tickSec = TICK_STEPS_SEC.find(function (s) { return W / 1000 / s <= 12; }) || 3600;
    const tickMs = tickSec * 1000;
    const ticks = [];
    for (let t = Math.ceil(win.t0 / tickMs) * tickMs; t <= win.t1; t += tickMs) {
      ticks.push({ t: t, x: xOf(t), label: t % (tickMs * 3) === 0 });
    }

    const rawBands = [], runs = [];
    let band = null, run = null, prevT = null;
    recs.forEach(function (f) {
      const gap = prevT !== null && f.t - prevT > gapMs;
      if (gap) { band = null; run = null; }
      if (f.inSs) {
        run = null;
        if (!band) { band = { a: f.t - stepMs / 2, b: 0 }; rawBands.push(band); }
        band.b = f.t + stepMs / 2;
      } else {
        band = null;
        if (typeof f.spdKph === "number") {
          if (!run) { run = []; runs.push(run); }
          run.push({ t: f.t, x: xOf(f.t), y: yOf(f.spdKph), spdKph: f.spdKph });
        } else {
          run = null;
        }
      }
      prevT = f.t;
    });
    const bands = [];
    rawBands.forEach(function (b) {
      const xa = Math.max(C.x0, xOf(b.a)), xb = Math.min(C.x1, xOf(b.b));
      if (xb > xa) bands.push({ x: xa, w: xb - xa });
    });

    return {
      win: win,
      step: step,
      ticks: ticks,
      bands: bands,
      runs: runs,
      limitKph: limitKph,
      limitY: yOf(limitKph),
      yTicks: [0, limitKph, C.maxKph].map(function (k) { return { kph: k, y: yOf(k) }; }),
      hasOutside: runs.some(function (r) { return r.some(function (p) { return p.t >= win.t0 && p.t <= win.t1; }); }),
      count: recs.filter(function (f) { return f.t >= win.t0 && f.t <= win.t1; }).length,
      xOf: xOf,
      yOf: yOf,
    };
  }

  // グラフ上の横位置(viewBox の x)→ 時刻[ms]。プロット域の外なら null
  function timeAtX(vx, win) {
    const C = CHART;
    if (vx < C.x0 - 4 || vx > C.x1 + 4) return null;
    const x = Math.min(C.x1, Math.max(C.x0, vx));
    return win.t0 + (x - C.x0) / (C.x1 - C.x0) * (win.t1 - win.t0);
  }

  /**
   * 押した時刻に最も近い記録を選ぶ(記録の間隔の 3/4 以内)。
   *   { reason: "ok", rec }   … SSエリア外の記録。この位置を地図に1点だけ出してよい
   *   { reason: "ss", rec }   … SSエリア内。位置は出さない
   *   { reason: "none" }      … その時刻の記録が無い。位置は出さない
   */
  function pickRecord(hist, tMs) {
    const tol = Math.max(stepSec(hist) * 0.75, 1.5) * 1000;
    let best = null;
    hist.forEach(function (f) {
      const d = Math.abs(f.t - tMs);
      if (d <= tol && (!best || d < Math.abs(best.t - tMs))) best = f;
    });
    if (!best) return { reason: "none", rec: null };
    return { reason: best.inSs ? "ss" : "ok", rec: best };
  }

  // ---- なめらか表示(任意のモード)-------------------------------------------------
  // 位置は端末から届く(SSエリア内は約1〜2秒毎、SSエリア外は10秒毎にまとめて)。管制は1秒毎に取りに行くが、
  // 最新の点に置くだけだとピンが飛び飛びに動く。このモードでは「遅延 delay 前にいた位置」を、
  // 届いている記録の間を直線でつないで出す(= 少し古いが連続して動く)。
  // 遅延は車ごとに、その車の記録の届き方から決める(smoothDelayTarget → nextSmoothDelay で少しずつ近づける)。
  // 逐次送信の車は数秒、10秒バッチの車は十数秒になる。
  // 遅らせるのは地図のピンの位置だけ。一覧・状態・アラート(SOS / OK / 停止)は遅らせない。
  // 走行中でない車(停止・SOS・OK・未受信)は呼び出し側が最新位置に置く。
  // 【守ること】返すのは1点だけ。ここで使う記録を地図に線や点列として描かない。
  const SMOOTH_DELAY_MS = 16000;       // 遅延の上限(= 既定値)。10秒バッチ + 取得間隔 + 余裕を十分に覆う
  const SMOOTH_DELAY_MIN_MS = 3000;    // 遅延の下限
  const SMOOTH_POLL_MS = 1000;         // 管制の取得間隔(console.html の POLL_LIVE_MS と同じ)
  const SMOOTH_MARGIN_MS = 1000;       // 余裕
  const SMOOTH_LAG_WINDOW_MS = 20000;  // 届き方を見る範囲(受信時刻が直近この時間の記録)
  const SMOOTH_RATE = 0.5;             // 遅延を変える速さの上限(表示時刻1秒あたり0.5秒。1未満なのでピンは逆戻りしない)
  const SMOOTH_RESET_MS = 5000;        // 前回の更新からこれ以上空いたら(シーク・久しぶりの表示)目標値へ直接合わせる
  const SMOOTH_GAP_MS = 30000;         // 記録がこれ以上空いた区間は直線でつながない(トンネル等。分からない所を描かない)

  // 端末の時計のずれ = 「受信時刻 − 端末時刻」の最小値(直近40件)。受信時刻が無ければ null。
  function clockOffset(hist) {
    let off = null;
    for (let i = hist.length - 1; i >= 0 && i >= hist.length - 40; i--) {
      const h = hist[i];
      if (typeof h.r === "number" && (off === null || h.r - h.t < off)) off = h.r - h.t;
    }
    return off;
  }

  // その車に望ましい遅延(ms)。直近 SMOOTH_LAG_WINDOW_MS に受信した記録 b について
  //   必要な遅れ = (b と1つ前の記録の端末時刻の間隔) + (b の到着の遅れ = r − t − 時計のずれ)
  // の最大値に、取得間隔と余裕を足し、[下限, 上限] に収める。
  // (表示時刻が a と b の間にあるうちに b が届いている必要がある、という条件。30秒超の間隔は補間しないので数えない)
  // 直近に受信した記録が無ければ null(呼び出し側は今の遅延を保つ)。
  // opts = { pollMs, marginMs, windowMs, minMs, maxMs }(省略時は上の定数)
  function smoothDelayTarget(hist, serverNow, opts) {
    if (!hist || hist.length === 0) return null;
    opts = opts || {};
    const pollMs = opts.pollMs !== undefined ? opts.pollMs : SMOOTH_POLL_MS;
    const marginMs = opts.marginMs !== undefined ? opts.marginMs : SMOOTH_MARGIN_MS;
    const windowMs = opts.windowMs !== undefined ? opts.windowMs : SMOOTH_LAG_WINDOW_MS;
    const minMs = opts.minMs !== undefined ? opts.minMs : SMOOTH_DELAY_MIN_MS;
    const maxMs = opts.maxMs !== undefined ? opts.maxMs : SMOOTH_DELAY_MS;
    const off = clockOffset(hist);
    if (off === null) return null;
    let need = null;
    for (let i = hist.length - 1; i >= 0; i--) {
      const b = hist[i];
      if (typeof b.r !== "number") continue;
      if (b.r < serverNow - windowMs) break;     // 古い順に並んでいる(受信時刻もほぼ単調)
      if (b.r > serverNow) continue;             // 表示時刻より後に届いたもの(リプレイ)
      const a = hist[i - 1];
      const step = a && b.t - a.t > 0 && b.t - a.t <= SMOOTH_GAP_MS ? b.t - a.t : 0;
      const v = step + Math.max(0, b.r - b.t - off);
      if (need === null || v > need) need = v;
    }
    if (need === null) return null;
    return Math.min(maxMs, Math.max(minMs, need + pollMs + marginMs));
  }

  // 今の遅延 cur を目標 target へ近づけた次の遅延。dtMs = 前回からの表示時刻の経過。
  // 変化は dtMs × SMOOTH_RATE まで(表示時刻 = 現在 − 遅延 が逆戻りしない)。
  // cur が無い・dtMs が負(巻き戻し)・SMOOTH_RESET_MS 超(シーク等)のときは target へ直接合わせる。
  // target が null(届き方が分からない)なら今の遅延を保つ(cur も無ければ上限)。
  function nextSmoothDelay(cur, target, dtMs, rate) {
    rate = rate === undefined ? SMOOTH_RATE : rate;
    if (cur === null || cur === undefined) return target === null || target === undefined ? SMOOTH_DELAY_MS : target;
    if (target === null || target === undefined) return cur;
    if (!(dtMs >= 0) || dtMs > SMOOTH_RESET_MS) return target;
    const step = dtMs * rate;
    if (target > cur) return Math.min(target, cur + step);
    return Math.max(target, cur - step);
  }

  // hist = LapDetect の history(古い順。t = 端末時刻、r = 受信時刻)。serverNow = サーバー時刻(ms)。
  // 端末の時計のずれは「受信時刻 − 端末時刻」の最小値(直近の記録)で打ち消す。
  function smoothPosition(hist, serverNow, delayMs) {
    if (!hist || hist.length === 0) return null;
    const last = hist[hist.length - 1];
    const off = clockOffset(hist);
    const target = serverNow - (delayMs === undefined ? SMOOTH_DELAY_MS : delayMs) - (off || 0);
    if (target >= last.t) return [last.lat, last.lon];
    for (let i = hist.length - 2; i >= 0; i--) {
      const a = hist[i], b = hist[i + 1];
      if (a.t > target) continue;
      if (b.t - a.t > SMOOTH_GAP_MS || b.t <= a.t) return [a.lat, a.lon];
      const k = (target - a.t) / (b.t - a.t);
      return [a.lat + (b.lat - a.lat) * k, a.lon + (b.lon - a.lon) * k];
    }
    return [hist[0].lat, hist[0].lon];
  }

  // 地図の表示範囲を1クリックで合わせるボタンの一覧(地図の見た目は変えず、表示範囲だけを動かす)。
  // course = LapGeo.buildCourse の結果(null = コース未登録)、cars = state.cars。
  // 戻り値: [{ key, label, points: [[lat,lon], …] }]
  //   "all"       コース全体(全 SS エリア+地点)。管制を開いた直後の表示範囲と同じ
  //   "area:<id>" SS エリア1つ(登録順)
  //   "cars"      位置が分かっている全車(points が空なら押しても動かさない)
  function viewTargets(course, cars) {
    const out = [];
    if (course) {
      let all = [];
      course.areas.forEach(function (a) { all = all.concat(a.ring); });
      course.pois.forEach(function (p) { all.push(p.latlng); });
      out.push({ key: "all", label: "コース全体", points: all });
      course.areas.forEach(function (a) {
        out.push({ key: "area:" + a.id, label: a.name, points: a.ring.slice() });
      });
    }
    out.push({
      key: "cars", label: "全車",
      points: (cars || []).filter(function (c) { return c.latlng; }).map(function (c) { return c.latlng; }),
    });
    return out;
  }

  return {
    viewTargets: viewTargets,
    smoothPosition: smoothPosition,
    smoothDelayTarget: smoothDelayTarget,
    nextSmoothDelay: nextSmoothDelay,
    SMOOTH_DELAY_MS: SMOOTH_DELAY_MS,
    SMOOTH_DELAY_MIN_MS: SMOOTH_DELAY_MIN_MS,
    STATUS_LABEL: STATUS_LABEL,
    statusLabel: statusLabel,
    fmtSec: fmtSec,
    sortCars: sortCars,
    badge: badge,
    rowClass: rowClass,
    carRows: carRows,
    selectedPanel: selectedPanel,
    kpi: kpi,
    LV_ICON: LV_ICON,
    alertKey: alertKey,
    speedingSpan: speedingSpan,
    feedEntries: feedEntries,
    sosCars: sosCars,
    poiTone: poiTone,
    CHART: CHART,
    chartWindow: chartWindow,
    stepSec: stepSec,
    chartModel: chartModel,
    timeAtX: timeAtX,
    pickRecord: pickRecord,
  };
})();

// Node(テストハーネス)からも使えるように
if (typeof module !== "undefined" && module.exports) module.exports = RallyConsoleView;
