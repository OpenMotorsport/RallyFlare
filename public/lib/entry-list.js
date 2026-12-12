// entry-list.js — エントリーリスト(ゼッケン)の入力書式・表示順・参加 URL(画面ロジックの純粋抽出)
//
// docs/auth.md 5.1 の契約どおり。DOM を持たない(classic <script src> と CommonJS の両対応)。
// - parseEntrySpec(text) → {cars, errors}: "0, 00, 1-3, S1" → ["0","00","1","2","3","S1"]
// - compareCarNo(a, b): 表示順。数字だけのゼッケンを数値順で先に、同値なら文字列長 → 文字列順
// - driverUrl(baseHref, event, car, token): 競技者画面の参加 URL(絶対 URL)
// ゼッケンは文字列。"0" と "00" は別の車(数値にしない・大文字小文字も区別する)。

const RallyEntryList = (function () {
  "use strict";

  const CAR_RE = /^[A-Za-z0-9_-]{1,12}$/;
  const MAX_CARS = 500;

  /** 全角英数字・記号を半角に、波ダッシュ・長音・マイナス記号を "-" に、全角空白を半角空白に。 */
  function normalize(text) {
    return String(text)
      .replace(/[！-～]/g, function (ch) { return String.fromCharCode(ch.charCodeAt(0) - 0xFEE0); })
      .replace(/　/g, " ")
      .replace(/[〜~ー−]/g, "-");   // 〜(U+301C)・~・ー(U+30FC)・−(U+2212)。～(U+FF5E)は上で ~ になっている
  }

  function hasLeadingZero(s) { return s.length > 1 && s.charAt(0) === "0"; }

  function parseEntrySpec(text) {
    const cars = [];
    const errors = [];
    const seen = Object.create(null);
    let overflow = false;

    // 追加できたら true。500 台を超えた時点で以後は数えない(巨大な範囲を展開しきらない)
    function add(car) {
      if (seen[car]) return true;
      if (cars.length >= MAX_CARS) {
        if (!overflow) { overflow = true; errors.push("合計 " + MAX_CARS + " 台を超えています"); }
        return false;
      }
      seen[car] = true;
      cars.push(car);
      return true;
    }

    // "1 - 60" のように "-" の前後に空白がある範囲も1項目にまとめてから区切る
    const items = normalize(text === undefined || text === null ? "" : text)
      .replace(/(\d)[ \t]*-[ \t]*(\d)/g, "$1-$2")
      .split(/[,、\s]+/)
      .filter(function (s) { return s !== ""; });

    for (let i = 0; i < items.length && !overflow; i++) {
      const item = items[i];
      const m = /^(\d+)-(\d+)$/.exec(item);
      if (!m) {
        // "-" "_" だけ・"-" で始まる/終わる項目は、範囲の書き損じとみなしてエラーにする
        if (/^[-_]+$/.test(item) || item.charAt(0) === "-" || item.charAt(item.length - 1) === "-") {
          errors.push("「" + item + "」: 範囲は 数字-数字 で書いてください(例 1-60)");
        } else if (CAR_RE.test(item)) add(item);
        else errors.push("「" + item + "」: ゼッケンは英数字と _ - の 1〜12 文字です");
        continue;
      }
      const a = m[1], b = m[2];
      const zero = hasLeadingZero(a) || hasLeadingZero(b);
      if (zero && a.length !== b.length) {
        errors.push("「" + item + "」: 先頭が 0 の範囲は両端を同じ桁数にしてください(例 01-09)");
        continue;
      }
      const from = Number(a), to = Number(b);
      if (!(from <= to)) {
        errors.push("「" + item + "」: 範囲は 始点 ≦ 終点 にしてください");
        continue;
      }
      const width = zero ? a.length : 0;
      if (width > 12 || String(to).length > 12) {
        errors.push("「" + item + "」: ゼッケンは 12 文字までです");
        continue;
      }
      for (let n = from; n <= to; n++) {
        let s = String(n);
        while (s.length < width) s = "0" + s;
        if (!add(s)) break;
      }
    }
    return { cars: cars, errors: errors };
  }

  // ---- 表示順 -----------------------------------------------------------------------
  function cmpStr(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

  /** 数字列どうしを数値として比べる(桁数に上限なし。先頭の 0 は値に含めない)。 */
  function cmpDigits(a, b) {
    const x = a.replace(/^0+/, ""), y = b.replace(/^0+/, "");
    return (x.length - y.length) || cmpStr(x, y);
  }

  /** 数字を含む英字ゼッケンどうし("S2" < "S10")。数字の塊は数値、それ以外は文字列順、数字の塊が先。 */
  function cmpNatural(a, b) {
    const pa = a.match(/\d+|\D+/g) || [], pb = b.match(/\d+|\D+/g) || [];
    const n = Math.min(pa.length, pb.length);
    for (let i = 0; i < n; i++) {
      const da = /^\d/.test(pa[i]), db = /^\d/.test(pb[i]);
      let c;
      if (da && db) c = cmpDigits(pa[i], pb[i]);
      else if (da !== db) c = da ? -1 : 1;
      else c = cmpStr(pa[i], pb[i]);
      if (c) return c;
    }
    return pa.length - pb.length;
  }

  /** 表示順: 0 < 00 < 1 < 2 < 10 < 8A < S1。数字だけのゼッケンが先(数値順)、同値なら文字列長 → 文字列順。 */
  function compareCarNo(a, b) {
    a = String(a); b = String(b);
    const na = /^\d+$/.test(a), nb = /^\d+$/.test(b);
    let c;
    if (na && nb) c = cmpDigits(a, b);
    else if (na !== nb) c = na ? -1 : 1;
    else c = cmpNatural(a, b);
    return c || (a.length - b.length) || cmpStr(a, b);
  }

  // ---- 参加 URL ----------------------------------------------------------------------
  /** baseHref(今のページの URL など)と同じ階層の driver.html への絶対 URL。 */
  function driverUrl(baseHref, event, car, token) {
    const rel = "driver.html?event=" + encodeURIComponent(event) +
      "&car=" + encodeURIComponent(car) +
      "&token=" + encodeURIComponent(token);
    return new URL(rel, baseHref).href;
  }

  return {
    CAR_RE: CAR_RE,
    MAX_CARS: MAX_CARS,
    normalize: normalize,
    parseEntrySpec: parseEntrySpec,
    compareCarNo: compareCarNo,
    driverUrl: driverUrl,
  };
})();

// Node(テストハーネス)からも使えるように
if (typeof module !== "undefined" && module.exports) module.exports = RallyEntryList;
