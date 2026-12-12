// driver-view.js — 競技者クライアントのエリア表示・速度警告・送信タイミング(純粋抽出)
//
// エリアチップ・速度警告の判定を Geolocation/DOM から切り離した純粋関数。速度監視は
// 「コース登録済みかつSSエリア外で 60 km/h 以上」(絶対基準。SSエリア内とコース未登録では出さない。
// detect.js の DETECTION_RULES.speedLimitKph と一致)。

const RallyDriverView = (function () {
  "use strict";

  // area = course.areaAt() の結果({id,name,...} | null)
  function zoneChip(area, hasCourse) {
    if (!hasCourse) return { text: "コース未登録(位置は送信されています)", cls: "" };
    if (area) return { text: area.name + " · SSエリア内", cls: "ss" };
    return { text: "SSエリア外 · 60 km/h 以上は管制に記録", cls: "" };
  }

  // opts = { inSs, hasCourse, kph, stopSince=null, now=0, sosActive=false, limitKph=60 }
  function speedWarning(opts) {
    opts = opts || {};
    const kph = opts.kph;
    const stopSince = opts.stopSince !== undefined ? opts.stopSince : null;
    const now = opts.now || 0;
    const sosActive = !!opts.sosActive;
    const limitKph = opts.limitKph !== undefined ? opts.limitKph : 60;

    const watched = !!opts.hasCourse && !opts.inSs && kph !== null && kph !== undefined;
    if (watched && kph >= limitKph) {
      return { level: 2, text: "⚠ 速度超過 — 管制に記録されます" };
    }
    if (watched && kph >= limitKph - 5) {
      return { level: 1, text: "⚠ 速度注意(基準 " + limitKph + " km/h)" };
    }
    if (stopSince !== null && (now - stopSince) > 10000 && !sosActive) {
      return { level: 1, text: "停止中 — 30秒で管制に通知されます" };
    }
    return { level: 0, text: "" };
  }

  // OK 送信の表示。state = "sending"(押した・まだ届いていない)/ "sent"(サーバーが受け取った)/ "blocked"(参加URLが無効で送れない)
  // opts = { state, pressedAt, sentAt, afterSos }(時刻は表示用の文字列)
  // 戻り値: cls = 見た目の種別、mark/title/detail = 全画面の確認表示、line = 走行画面に残す1行、autoClose = 自動で閉じてよいか
  function okNotice(opts) {
    opts = opts || {};
    if (opts.state === "sent") {
      return {
        cls: "sent", mark: "✓", title: "OK 送信済み",
        detail: opts.afterSos
          ? "主催者(ラリーコントロール)に届きました。SOSの表示は解除されます。"
          : "主催者(ラリーコントロール)に届きました(乗員無事)。",
        time: (opts.sentAt || "") + " 到達",
        line: "✓ OK 送信済み(" + (opts.sentAt || "") + " 到達)",
        autoClose: true,
      };
    }
    if (opts.state === "blocked") {
      return {
        cls: "blocked", mark: "!", title: "OK を送信できません",
        detail: "参加URLが無効です。主催者に確認してください",
        time: (opts.pressedAt || "") + " 押下",
        line: "⚠ OK 未送信 — 参加URLが無効です",
        autoClose: false,
      };
    }
    return {
      cls: "sending", mark: "…", title: "OK 送信中",
      detail: "まだ主催者に届いていません。圏外のときは、電波が戻りしだい自動で送ります。このページを閉じないでください。",
      time: (opts.pressedAt || "") + " 押下",
      line: "… OK 送信中 — まだ届いていません(" + (opts.pressedAt || "") + " 押下)",
      autoClose: false,
    };
  }

  // ---- 位置の送信タイミング ----------------------------------------------------------
  // SSエリア外(とコース未登録)は10秒毎のバッチ送信だけ。SSエリア内は、位置が更新されるたびに
  // たまっている分をすぐ送る(管制で数秒遅れのなめらか表示にするため)。ただし:
  //   - 送信中は次を出さない(その間の点は queue にたまり、次回まとめて送る)
  //   - 直前の送信の開始から SEND_MIN_GAP_MS 未満なら送らない(GPS が高頻度な端末でもサーバーを叩かない)
  //   - 直前の送信が失敗(圏外・サーバーエラー)なら逐次送信をやめ、10秒タイマーの再送に任せる
  //   - 403(参加URLが無効)で送信停止中は送らない
  const SEND_MIN_GAP_MS = 1000;

  // o = { inSs, queueLen, sending, blocked, lastFailed, now, lastAttemptAt(null = 未送信), minGapMs? }
  function sendNow(o) {
    o = o || {};
    if (!o.inSs || o.blocked || o.sending || o.lastFailed || !(o.queueLen > 0)) return false;
    const gap = o.minGapMs !== undefined ? o.minGapMs : SEND_MIN_GAP_MS;
    return o.lastAttemptAt === null || o.lastAttemptAt === undefined || o.now - o.lastAttemptAt >= gap;
  }

  return {
    zoneChip: zoneChip,
    sendNow: sendNow,
    SEND_MIN_GAP_MS: SEND_MIN_GAP_MS,
    speedWarning: speedWarning,
    okNotice: okNotice,
  };
})();

// Node(テストハーネス)からも使えるように
if (typeof module !== "undefined" && module.exports) module.exports = RallyDriverView;
