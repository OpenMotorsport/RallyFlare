// detect.js — 検知エンジン(増分ステートマシン・依存: geo.js のコースモデルのみ)
//
// DETECTION_RULES と判定は docs/rally-mvp.md 5.3 の表と 1対1 対応
// (mockup/js/sim-engine-after.js と同じルール群の実運用版)。しきい値を変えるときは
// packs/rally/ruleset.json と mockup/js/sim-engine-after.js も揃えること。
//
// 区間の概念は「SSエリア内 / エリア外」の2値だけである(geo.js の areaAt)。
// 区間分割も区間別の制限速度も持たない。速度超過は「SSエリア外で speedLimitKph 以上が
// speedOverSec 継続」の絶対基準(docs/design-constraints.md 条件5)。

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

const LapDetect = (function () {
  "use strict";

  // 1台あたりに保持する「時刻 → 位置・速度」の件数上限(1.5秒間隔でおよそ1時間)。
  // 速度グラフと「グラフで押した時刻の位置を1点だけ出す」ために持つ。
  // 【守ること】この記録を地図に線や点列として描いてはならない。
  const HISTORY_MAX = 2400;

  // 速度超過の「継続」とみなす記録間隔の上限。これより空いたら数え直す。
  const SPEED_GAP_MS = 15000;

  /**
   * createDetector(course) — course は LapGeo.buildCourse() の結果(null可: コース未登録でも動く)
   *
   * 使い方:
   *   ingestPoint(car, {t,lat,lon,spdMps,acc,received}) … 受信した位置(id昇順で渡す)
   *   ingestEvent(car, {t,type,lat,lon})                … sos / ok / stop メッセージ
   *   evaluate(nowMs) → {cars:[…], alerts:[…], summary:{running,stopped,sos,lost}}
   *     alerts は累積(新しい順)。時間経過による発火(停止エスカレーション・通信途絶)も
   *     evaluate 内で行うので、新規受信がなくても定期的に呼ぶこと。
   *   history(car) → [{t,lat,lon,spdKph,inSs,r}, …](古い順。速度グラフ用)
   *
   * コース未登録(course=null)のときは SS の内外が分からないので、速度監視は行わず、
   * 停止はエリア外と同じ弱い扱いにする。
   */
  function createDetector(course, opts) {
    const R = DETECTION_RULES;
    // opts.onAlert(alert): アラートが生まれた時に1回呼ぶ(任意)。フィードは直近300件しか持たないので、
    // 全期間の一覧(リプレイの速度超過一覧)を作る側はこれで拾う。渡されるのは同じオブジェクトで、継続系は後から更新される。
    const onAlert = opts && typeof opts.onAlert === "function" ? opts.onAlert : null;
    const cars = new Map(); // car -> state
    const alerts = [];      // {t, level, carNo, title, text, latlng, proto}

    function carState(no) {
      let s = cars.get(no);
      if (!s) {
        s = {
          no: no,
          lastFix: null,        // {t,lat,lon,spdKph,acc,received}
          area: null,           // 現在いる SSエリア {id,name,ring}(エリア外・コース未登録なら null)
          history: [],          // {t,lat,lon,spdKph,inSs}
          // 停止
          stopStart: null,      // 停止開始(fix.tドメイン, ms)
          stopStage: 0,         // 0:なし 1:検知済 2:警告済 3:重大済
          stopArea: null,       // 停止開始時点の SSエリア(null = エリア外)
          // 応答
          sosT: null,
          okT: null,
          // 速度超過
          overStart: null,
          overMax: 0,
          overAlert: null,      // 発火済みアラートへの参照(継続中は本文更新)
          // 通信
          lostStage: 0,         // 0:正常 1:未受信表示済 2:途絶警告済
        };
        cars.set(no, s);
      }
      return s;
    }

    function pushAlert(a) {
      alerts.unshift(a);
      if (alerts.length > 300) alerts.pop();
      if (onAlert) onAlert(a);
      return a;
    }

    // 位置の文字表現(一覧の「位置」列・アラート本文)。地図上の表現ではない。
    function zoneLabel(area) {
      if (!course) return "コース未登録";
      return area ? area.id + "内" : "SS外";
    }

    function ingestPoint(no, f) {
      const s = carState(no);
      // 速度: 受信機出力(m/s)を優先、無ければ前の点から導出
      let spdKph = null;
      if (typeof f.spdMps === "number") {
        spdKph = f.spdMps * 3.6;
      } else if (s.lastFix && f.t > s.lastFix.t) {
        const dt = (f.t - s.lastFix.t) / 1000;
        if (dt > 0 && dt < 60) {
          spdKph = LapGeo.havM([s.lastFix.lat, s.lastFix.lon], [f.lat, f.lon]) / dt * 3.6;
        }
      }
      const fix = { t: f.t, lat: f.lat, lon: f.lon, spdKph: spdKph, acc: f.acc, received: f.received };
      const prevT = s.lastFix ? s.lastFix.t : null;
      s.lastFix = fix;

      // 区間判定: SSエリア(面)の内外だけ
      s.area = course ? course.areaAt(f.lat, f.lon) : null;

      s.history.push({ t: fix.t, lat: fix.lat, lon: fix.lon, spdKph: spdKph, inSs: !!s.area, r: fix.received }); // r = 受信時刻(なめらか表示の時計合わせ用)
      if (s.history.length > HISTORY_MAX) s.history.splice(0, s.history.length - HISTORY_MAX);

      // 受信が再開したら通信ステージをリセット
      if (s.lostStage !== 0) {
        s.lostStage = 0;
        pushAlert({
          t: fix.received, level: "ok", carNo: no,
          title: "受信再開", text: "位置の受信が再開しました",
          latlng: [fix.lat, fix.lon],
        });
      }

      // 停止の開始/解除(fix.t ドメイン)
      if (spdKph !== null) {
        if (spdKph < R.stopSpeedKph) {
          if (s.stopStart === null) {
            s.stopStart = fix.t;
            s.stopStage = 0;
            s.stopArea = s.area;
          }
        } else if (s.stopStart !== null) {
          s.stopStart = null;
          s.stopStage = 0;
          s.stopArea = null;
          if (s.okT !== null) s.okT = null; // 走行再開でOK状態も解除
        }
      }

      // 速度超過(SSエリア外のみ。コース未登録なら監視しない)
      if (course && !s.area && spdKph !== null && spdKph >= R.speedLimitKph) {
        // 記録が途切れた(トンネル等)あとの点は、前の超過の続きとして数えない。
        // 間の速度が分からないのに「継続」とすると、証跡が事実と違ってしまう。
        if (s.overStart !== null && prevT !== null && fix.t - prevT > SPEED_GAP_MS) {
          s.overStart = null;
          s.overAlert = null;
        }
        if (s.overStart === null) { s.overStart = fix.t; s.overMax = 0; }
        s.overMax = Math.max(s.overMax, spdKph);
        const durMs = fix.t - s.overStart;
        const durSec = Math.round(durMs / 1000); // 表示用。発火の判定は丸めない
        if (durMs >= R.speedOverSec * 1000 && !s.overAlert) {
          s.overAlert = pushAlert({
            t: fix.t, level: "caution", carNo: no, kind: "speeding",
            title: "速度超過(SS外)",
            text: "", latlng: [fix.lat, fix.lon],
            from: s.overStart, to: fix.t, // 超過していた時間帯(速度グラフの表示位置合わせ用)
            proto: "",
          });
        }
        if (s.overAlert) {
          s.overAlert.to = fix.t;
          s.overAlert.maxKph = Math.round(s.overMax); // 一覧・CSV 用の数値(本文と同じ値)
          s.overAlert.overSec = durSec;
          s.overAlert.text = "SSエリア外で最高 " + Math.round(s.overMax) + " km/h(基準" + R.speedLimitKph +
                             ")/ 約" + durSec + "秒継続 — 証跡を記録";
          s.overAlert.proto = JSON.stringify({
            v: 1, type: "speeding", car: no, trigger: "auto", zone: "outside_ss",
            thresholdKph: R.speedLimitKph, maxKph: Math.round(s.overMax), overSec: durSec,
          }, null, 1);
        }
      } else if (s.overStart !== null) {
        s.overStart = null;
        s.overAlert = null; // アラート自体は履歴に残る(参照を切るだけ)
      }
    }

    function ingestEvent(no, ev) {
      const s = carState(no);
      const latlng = ev.lat !== null && ev.lat !== undefined
        ? [ev.lat, ev.lon]
        : (s.lastFix ? [s.lastFix.lat, s.lastFix.lon] : null);
      if (ev.type === "sos") {
        s.sosT = ev.t;
        s.okT = null;
        pushAlert({
          t: ev.t, level: "sos", carNo: no,
          title: "SOS発報", text: zoneLabel(s.area) + " から乗員がSOSを発報",
          latlng: latlng,
          proto: JSON.stringify({ v: 1, type: "sos", car: no, t: ev.t, lat: ev.lat, lon: ev.lon, trigger: "manual" }, null, 1),
        });
      } else if (ev.type === "ok") {
        s.okT = ev.t;
        const wasSos = s.sosT !== null;
        s.sosT = null;
        pushAlert({
          t: ev.t, level: "ok", carNo: no,
          title: "乗員OK受信",
          text: wasSos ? "乗員から OK 発報(SOS解除)" : "乗員から OK 発報。車両は " + zoneLabel(s.area) + " で停止中",
          latlng: latlng,
        });
      } else if (ev.type === "stop") {
        // 端末側の停止自己申告(コンソール側検知と独立)。情報として記録
        pushAlert({
          t: ev.t, level: "info", carNo: no,
          title: "停止(端末検知)", text: "端末が停止を自己申告(" + ((ev.payload && ev.payload.stopSec) || "?") + "秒)",
          latlng: latlng,
        });
      }
    }

    /** 時間経過による発火と、現在状態のスナップショット生成 */
    function evaluate(nowMs) {
      const list = [];
      cars.forEach(function (s, no) {
        const f = s.lastFix;
        const lastAgo = f ? (nowMs - f.received) / 1000 : Infinity;

        // --- 通信途絶(受信時刻ドメイン: 端末時計のずれに影響されない) ---
        if (f && lastAgo >= R.commLostSec && s.lostStage === 0) {
          s.lostStage = 1;
          pushAlert({
            t: f.received + R.commLostSec * 1000, level: "info", carNo: no,
            title: "未受信", text: "最終受信から" + R.commLostSec + "秒以上。最終受信位置を表示(圏外の可能性)",
            latlng: [f.lat, f.lon],
          });
        }
        if (f && lastAgo >= R.commLostAlertSec && s.lostStage === 1) {
          s.lostStage = 2;
          pushAlert({
            t: f.received + R.commLostAlertSec * 1000, level: "warn", carNo: no,
            title: "通信途絶", text: "最終受信から" + R.commLostAlertSec + "秒超。停止検知と合わせて状況確認を",
            latlng: [f.lat, f.lon],
          });
        }

        // --- 停止のエスカレーション(fix.tドメイン) ---
        let stopSec = null;
        const inSS = s.stopArea !== null;
        if (s.stopStart !== null && f) {
          stopSec = Math.floor((f.t - s.stopStart) / 1000 + Math.min(lastAgo, R.commLostSec));
          const where = inSS ? s.stopArea.name + " のエリア内で停止" : null;
          const answered = s.okT !== null || s.sosT !== null;
          if (stopSec >= R.stopSec && s.stopStage < 1) {
            s.stopStage = 1;
            const alertT = s.stopStart + R.stopSec * 1000;
            // SOS/OK が先に届いているなら冗長な停止検知は出さない(状態表示には反映される)
            const preempted = (s.sosT !== null && s.sosT <= alertT) || (s.okT !== null && s.okT <= alertT);
            if (!preempted) {
              pushAlert({
                t: alertT,
                level: inSS ? "warn" : "info", carNo: no,
                title: inSS ? "停止検知" : "停止(SS外)",
                text: inSS ? where + "(" + R.stopSec + "秒継続)"
                           : (course ? "SSエリア外で停止中(信号・渋滞の可能性)" : "停止中(コース未登録)"),
                latlng: [f.lat, f.lon],
                proto: JSON.stringify(Object.assign(
                  { v: 1, type: "stop", car: no, trigger: "auto", stopSec: R.stopSec },
                  inSS ? { area: s.stopArea.id } : {}), null, 1),
              });
            }
          }
          if (inSS && stopSec >= R.ssStopWarnSec && s.stopStage < 2 && !answered) {
            s.stopStage = 2;
            pushAlert({
              t: s.stopStart + R.ssStopWarnSec * 1000, level: "warn", carNo: no,
              title: "停止継続", text: where + " " + R.ssStopWarnSec + "秒経過。応答なし",
              latlng: [f.lat, f.lon],
            });
          }
          if (inSS && stopSec >= R.ssStopCriticalSec && s.stopStage < 3 && !answered) {
            s.stopStage = 3;
            pushAlert({
              t: s.stopStart + R.ssStopCriticalSec * 1000, level: "critical", carNo: no,
              title: "停止・無応答", text: where + " " + R.ssStopCriticalSec + "秒。OK/SOSの発報なし。現地確認を検討",
              latlng: [f.lat, f.lon],
            });
          }
          if (!inSS && stopSec >= R.outsideStopInfoSec && s.stopStage < 2 && !answered) {
            s.stopStage = 2;
            pushAlert({
              t: s.stopStart + R.outsideStopInfoSec * 1000, level: "warn", carNo: no,
              title: "停止継続(SS外)",
              text: (course ? "SSエリア外で停止 " : "停止 ") + R.outsideStopInfoSec + "秒超",
              latlng: [f.lat, f.lon],
            });
          }
        }

        // --- 状態とレベル(リストのソートキー) ---
        let status = "running", level = 0;
        const stopped = s.stopStart !== null && stopSec !== null && stopSec >= R.stopSec;
        if (s.sosT !== null) { status = "sos"; level = 9; }
        else if (stopped && s.okT !== null) { status = "stopped-ok"; level = 2; }
        else if (stopped) {
          status = "stopped";
          level = inSS ? (s.stopStage >= 3 ? 6 : (s.stopStage >= 2 ? 4 : 3)) : (s.stopStage >= 2 ? 3 : 1);
        } else if (f && lastAgo >= R.commLostSec) { status = "lost"; level = 2; }
        if (s.overAlert && status === "running") level = Math.max(level, 3);

        list.push({
          no: no,
          status: status,
          level: level,
          latlng: f ? [f.lat, f.lon] : null,
          spdKph: f && f.spdKph !== null ? f.spdKph : 0,
          inSs: !!s.area,
          area: s.area ? { id: s.area.id, name: s.area.name } : null,
          zone: zoneLabel(s.area),
          lastFixAgo: lastAgo,
          stopSec: stopped ? stopSec : null,
          speeding: s.overAlert ? { ongoing: true, maxKph: Math.round(s.overMax) } : null,
        });
      });

      const summary = { running: 0, stopped: 0, sos: 0, lost: 0 };
      list.forEach(function (c) {
        if (c.status === "sos") summary.sos++;
        else if (c.status === "stopped" || c.status === "stopped-ok") summary.stopped++;
        else if (c.status === "lost") summary.lost++;
        else summary.running++;
      });

      // フィードは発生時刻の新しい順(リロード時も履歴の並びが安定するようtでソート)
      const sorted = alerts.slice().sort(function (a, b) { return b.t - a.t; });

      return { cars: list, alerts: sorted, summary: summary };
    }

    function history(no) {
      const s = cars.get(String(no));
      return s ? s.history : [];
    }

    return { ingestPoint: ingestPoint, ingestEvent: ingestEvent, evaluate: evaluate, history: history };
  }

  return { createDetector: createDetector, HISTORY_MAX: HISTORY_MAX };
})();

if (typeof module !== "undefined" && module.exports) module.exports = { LapDetect: LapDetect, DETECTION_RULES: DETECTION_RULES };
