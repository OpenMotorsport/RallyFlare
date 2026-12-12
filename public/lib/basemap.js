// basemap.js — 背景地図(タイル)の定義と切り替え
//
// 管制コンソールとコース登録が共用する。Leaflet(L)・保存先・通知は引数で受け取り、
// このファイル自体は DOM・グローバルに触れない(classic <script src> と CommonJS の両対応)。
//
// - 既定は OpenStreetMap。予備に地理院タイル(標準地図)。地図右上のコントロールで切り替えられ、選択は端末に保存する。
// - OSM のタイルは無保証(SLA なし・予告なく遮断されうる)。読み込みが失敗し続けたら予備へ1回だけ自動で切り替える
//   (自動の切り替えは保存しない。両方だめ=圏外のときに行ったり来たりしない)。
// - どちらの提供元も、タイルの先読み・一括取得・オフライン保存は不可。表示範囲を普通に読むだけにする。
// - 地理院タイルはズーム 5〜8 に追加の出典表記が要るので、9 以上だけ使う(minZoom: 9)。
//   全国表示のまま選んだときは、地図がズーム 9 まで自動で寄る。
// - 背景地図を替えても表示の設計制約(docs/design-constraints.md。SS を識別表示しない・ピンに状態を持たせない等)には関係しない。

const RallyBasemap = (function () {
  "use strict";

  const STORAGE_KEY = "rf_basemap";
  const ERROR_LIMIT = 6; // 1枚も読めないままこの回数失敗したら予備へ

  const LAYERS = [
    {
      id: "osm",
      name: "OpenStreetMap",
      url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
      options: {
        maxZoom: 18,
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
      },
    },
    {
      id: "gsi",
      name: "地理院地図",
      url: "https://cyberjapandata.gsi.go.jp/xyz/std/{z}/{x}/{y}.png",
      options: {
        minZoom: 9,
        maxZoom: 18,
        attribution: '<a href="https://maps.gsi.go.jp/development/ichiran.html">地理院タイル</a>',
      },
    },
  ];

  function byId(id) {
    for (let i = 0; i < LAYERS.length; i++) if (LAYERS[i].id === id) return LAYERS[i];
    return null;
  }

  /** 保存されていた id から最初に出すレイヤーを決める(不明な値は既定=先頭) */
  function pick(savedId) {
    return byId(savedId) || LAYERS[0];
  }

  /** いまのレイヤーがだめなときの切り替え先 */
  function fallbackOf(id) {
    for (let i = 0; i < LAYERS.length; i++) if (LAYERS[i].id !== id) return LAYERS[i];
    return null;
  }

  /**
   * 読み込み失敗の監視。レイヤーを出してから1枚も読めないまま limit 回失敗したら error() が true を返す(1回だけ)。
   * 1枚でも読めたら、そのレイヤーは生きているとみなして以後は切り替えない。
   */
  function makeErrorWatch(limit) {
    let errors = 0, loaded = false, fired = false;
    return {
      load: function () { loaded = true; },
      error: function () {
        if (loaded || fired) return false;
        errors++;
        if (errors >= limit) { fired = true; return true; }
        return false;
      },
    };
  }

  /**
   * 地図に背景地図と切り替えコントロールを付ける。
   * @param L       Leaflet
   * @param map     L.map
   * @param opts    { storage?: {getItem,setItem}, notify?: function(msg) }
   * @returns       { current(): id, use(id) }
   */
  function mount(L, map, opts) {
    opts = opts || {};
    const storage = opts.storage || null;
    const notify = opts.notify || function () {};
    const tiles = {};   // id -> L.tileLayer
    const named = {};   // 表示名 -> L.tileLayer(コントロール用)
    let current = null;
    let autoSwitched = false;

    function read() { try { return storage ? storage.getItem(STORAGE_KEY) : null; } catch (e) { return null; } }
    function write(id) { try { if (storage) storage.setItem(STORAGE_KEY, id); } catch (e) { /* 保存できなくても続行 */ } }

    LAYERS.forEach(function (def) {
      const layer = L.tileLayer(def.url, def.options);
      const watch = makeErrorWatch(ERROR_LIMIT);
      layer.on("tileload", watch.load);
      layer.on("tileerror", function () {
        if (current !== def.id || autoSwitched || !watch.error()) return;
        const fb = fallbackOf(def.id);
        if (!fb) return;
        autoSwitched = true;
        show(fb.id);
        notify(def.name + " を読み込めないため、背景地図を " + fb.name + " に切り替えました");
      });
      tiles[def.id] = layer;
      named[def.name] = layer;
    });

    function show(id) {
      if (!tiles[id] || current === id) return;
      if (current) map.removeLayer(tiles[current]);
      current = id;
      map.addLayer(tiles[id]);
    }

    show(pick(read()).id);
    const control = L.control.layers(named, null, { position: "topright", collapsed: true });
    // Leaflet(1.9.4)のコントロールは、現在のズームが minZoom 未満のレイヤーを選べなくする(入力を disabled にする)。
    // 全国表示(ズーム5)のままだと地理院地図(minZoom 9)が選べないので、この無効化を止める。
    // 選ぶと Leaflet が地図をそのレイヤーの minZoom まで自動で寄せる(地図側に minZoom を指定していないため)。
    control._checkDisabledLayers = function () {};
    control.addTo(map);

    // コントロールでの手動切り替えだけを保存する(自動の切り替えは保存しない)
    map.on("baselayerchange", function (e) {
      for (const id in tiles) {
        if (tiles[id] === e.layer) { current = id; write(id); }
      }
    });

    return {
      current: function () { return current; },
      use: function (id) { if (tiles[id]) { show(id); write(id); } },
    };
  }

  return {
    LAYERS: LAYERS, STORAGE_KEY: STORAGE_KEY, ERROR_LIMIT: ERROR_LIMIT,
    pick: pick, fallbackOf: fallbackOf, makeErrorWatch: makeErrorWatch, mount: mount,
  };
})();

if (typeof module !== "undefined" && module.exports) module.exports = RallyBasemap;
