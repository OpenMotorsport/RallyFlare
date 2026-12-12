// replay.js — 管制コンソールのリプレイ(過去データの再生)と速度超過一覧の純ロジック
//
// DOM・Leaflet・fetch を持たない(classic <script src> と CommonJS の両対応)。検知は再実装せず、
// 渡された検知エンジン(LapDetect.createDetector)へ、受信した順にデータを流し直すだけ。
//
// - 時間軸はサーバーの受信時刻(received)。ライブの管制が「その時刻に知っていたこと」をそのまま再現する
//   (端末がまとめて送った分は、届いた時刻にまとめて現れる。通信途絶も当時のとおりに出る)。
//   アラートの刻みはライブと同じ1秒。1秒未満で始まって終わった条件は、ライブ同様に記録されないことがある。
// - 行の形は state.php と同じ: 点 [id, car, t, lat, lon, spd, acc, received] / イベント [id, car, t, type, lat, lon, payload, received]
// - 【守ること】ここで持つ過去の位置を、地図に線や点列として描いてはならない。リプレイが地図に出すのは
//   「その時刻の各車の位置」だけ(ライブと同じ見た目)。軌跡は残さない(docs/design-constraints.md 条件4・6)。

const RallyReplay = (function () {
  "use strict";

  /** 行 → タイムラインの項目。at = 受信時刻 */
  function pointItem(r) { return { at: r[7], kind: "p", id: r[0], row: r }; }
  function eventItem(r) { return { at: r[7], kind: "e", id: r[0], row: r }; }

  // 受信時刻の昇順。同時刻は 点 → イベント、その中は id 昇順(ライブの取り込み順と同じ)
  function cmp(a, b) {
    return (a.at - b.at) || (a.kind === b.kind ? a.id - b.id : (a.kind === "p" ? -1 : 1));
  }

  /** 点とイベントの行から、時刻順のタイムラインを作る */
  function buildTimeline(pointRows, eventRows) {
    const tl = (pointRows || []).map(pointItem).concat((eventRows || []).map(eventItem));
    tl.sort(cmp);
    return tl;
  }

  /**
   * 後から届いた行をタイムラインの末尾へ足す(ポーリングで増えた分)。
   * 既存の末尾より古い受信時刻が混ざっていたら全体を並べ直し、true を返す(呼び出し側はプレイヤーを作り直す)。
   */
  function appendRows(timeline, pointRows, eventRows) {
    const add = buildTimeline(pointRows, eventRows);
    if (add.length === 0) return false;
    const resort = timeline.length > 0 && cmp(add[0], timeline[timeline.length - 1]) < 0;
    for (let i = 0; i < add.length; i++) timeline.push(add[i]);
    if (resort) timeline.sort(cmp);
    return resort;
  }

  /** タイムラインの最初と最後の受信時刻。空なら null */
  function range(timeline) {
    if (!timeline || timeline.length === 0) return null;
    return { t0: timeline[0].at, t1: timeline[timeline.length - 1].at };
  }

  /** 1項目を検知エンジンへ流す(console.html のライブ取り込みと同じ変換) */
  function feedItem(det, it) {
    const r = it.row;
    if (it.kind === "p") {
      det.ingestPoint(String(r[1]), {
        t: r[2], lat: r[3], lon: r[4],
        spdMps: r[5] === null ? undefined : r[5],
        acc: r[6], received: r[7],
      });
    } else {
      det.ingestEvent(String(r[1]), { t: r[2], type: r[3], lat: r[4], lon: r[5], payload: r[6] });
    }
  }

  /**
   * 再生プレイヤー。seek(T) は「受信時刻が T 以下の項目だけを流した検知エンジン」を返す。
   * 先へ進むときは差分だけ流し、戻るときは作り直して先頭から流し直す。
   * makeDetector() は新しい検知エンジンを返す関数。timeline は共有(appendRows で伸びてよい)。
   *
   * 停止の継続・未受信・通信途絶は evaluate() の中でしか発火しない(時間経過で出るアラート)。行を流すだけだと、
   * 途中で始まって終わったものが記録されないので、ライブの管制(1秒毎に evaluate)と同じ刻みで途中でも評価する。
   */
  const EVAL_STEP_MS = 1000;

  function createPlayer(makeDetector, timeline) {
    let det = makeDetector();
    let idx = 0;       // 次に流す項目
    let at = -Infinity; // 直近の seek 時刻
    let lastEval = -Infinity;

    function seek(T) {
      if (T < at) { det = makeDetector(); idx = 0; lastEval = -Infinity; }
      while (idx < timeline.length && timeline[idx].at <= T) {
        const it = timeline[idx++];
        if (it.at - lastEval >= EVAL_STEP_MS) { det.evaluate(it.at); lastEval = it.at; } // 流す前に、その時刻までの時間経過を反映
        feedItem(det, it);
      }
      at = T;
      return det;
    }
    return {
      seek: seek,
      get detector() { return det; },
      get fed() { return idx; },
      reset: function () { det = makeDetector(); idx = 0; at = -Infinity; lastEval = -Infinity; },
    };
  }

  /**
   * 全期間の速度超過(SSエリア外)の一覧。タイムライン全体を別の検知エンジンに流して拾う。
   * makeDetector(opts) は opts.onAlert を検知エンジンへ渡す関数。
   * 戻り値(発生順): [{ carNo, from, to, overSec, maxKph, lat, lon, at }]
   *   from / to = 超過していた時間帯(端末時刻 ms)、at = その超過の最後の点を受信した時刻(リプレイで開く位置)
   */
  function scanSpeeding(makeDetector, timeline) {
    const found = [];      // { a: アラート, at }
    const open = {};       // car -> found の要素(まだ伸びうるもの)
    let cur = null;        // いま流している項目
    const det = makeDetector({
      onAlert: function (a) {
        if (a.kind !== "speeding") return;
        const rec = { a: a, at: cur ? cur.at : 0 };
        found.push(rec);
        open[String(a.carNo)] = rec;
      },
    });
    for (let i = 0; i < timeline.length; i++) {
      cur = timeline[i];
      feedItem(det, cur);
      if (cur.kind === "p") {
        const rec = open[String(cur.row[1])];
        if (rec && rec.a.to === cur.row[2]) rec.at = cur.at; // この点で超過が伸びた
      }
    }
    return found.map(function (rec) {
      const a = rec.a;
      return {
        carNo: String(a.carNo), from: a.from, to: a.to,
        overSec: typeof a.overSec === "number" ? a.overSec : Math.round((a.to - a.from) / 1000),
        maxKph: typeof a.maxKph === "number" ? a.maxKph : null,
        lat: a.latlng ? a.latlng[0] : null, lon: a.latlng ? a.latlng[1] : null,
        at: rec.at,
      };
    }).sort(function (x, y) { return x.from - y.from; });
  }

  function csvCell(v) {
    const s = v === null || v === undefined ? "" : String(v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  /**
   * 速度超過一覧の CSV(ヘッダ行つき・CRLF)。fmtTime(ms) は時刻の整形関数。
   * ゼッケンは表計算ソフトで "00" が 0 にならないよう ="00" の形にする。
   */
  function speedingCsv(rows, opts) {
    opts = opts || {};
    const fmt = opts.fmtTime || function (ms) { return new Date(ms).toISOString(); };
    const lines = [["ゼッケン", "開始時刻", "終了時刻", "継続秒", "最高速度(km/h)", "基準(km/h)", "区分", "検知地点の緯度", "検知地点の経度"]];
    rows.forEach(function (r) {
      lines.push(['="' + r.carNo + '"', fmt(r.from), fmt(r.to), r.overSec, r.maxKph, opts.limitKph, "SSエリア外", r.lat, r.lon]);
    });
    return lines.map(function (l) { return l.map(csvCell).join(","); }).join("\r\n") + "\r\n";
  }

  /** 再生時刻を進める。終端に達したら止める。戻り値 { cursor, playing } */
  function advance(cursor, dtMs, speed, rng, playing) {
    if (!playing || !rng) return { cursor: cursor, playing: false };
    const next = cursor + dtMs * speed;
    if (next >= rng.t1) return { cursor: rng.t1, playing: false };
    return { cursor: Math.max(next, rng.t0), playing: true };
  }

  return {
    buildTimeline: buildTimeline, appendRows: appendRows, range: range, feedItem: feedItem,
    createPlayer: createPlayer, scanSpeeding: scanSpeeding, speedingCsv: speedingCsv, advance: advance,
  };
})();

if (typeof module !== "undefined" && module.exports) module.exports = RallyReplay;
