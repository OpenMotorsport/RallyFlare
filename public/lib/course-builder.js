// course-builder.js — コース登録の純ロジック(SSエリア+地点 → track-model・検証)
//
// 登録するのは「SS を大まかに囲んだ面(ポリゴン)」と「地点(POI: S / F / SP など)」だけ。
// 走行ルート(線形)・リエゾン区間・区間別制限速度は持たない(docs/design-constraints.md 条件4・5)。
// DOM/Leaflet に依存しない。構造の検証は js/geo.js の validateTrackModel に任せ、
// ここでは面としての妥当性(交差・面積)と id の一意性だけを足す。
//
// 編集用の状態:
//   areas: [{ id, name, vertices: [[lat,lon], …] }]   リングは閉じない(先頭点を末尾に繰り返さない)
//   pois:  [{ id, name, label, latlng: [lat,lon] }]   互いに線で結ばない

const RallyCourseBuilder = (function () {
  "use strict";

  // ブラウザでは geo.js の classic script が定義したトップレベル const(bare name)を使う
  const Geo = (typeof module !== "undefined" && module.exports)
    ? require("../js/geo.js")
    : LapGeo; // eslint-disable-line no-undef

  const MAX_VERTICES = Geo.MAX_RING_POINTS - 1; // リングは閉じ点を含めて MAX_RING_POINTS まで
  const WARN_VERTICES = 40;                     // これを超えたら「粗いままでよい」と注意する
  const MIN_AREA_M2 = 10000;                    // 0.01 km² 未満は誤操作とみなす
  const LABEL_MAX = 3;

  function round5(v) { return Math.round(v * 1e5) / 1e5; }
  function str(v) { return typeof v === "string" ? v.trim() : ""; }

  // ---- 幾何(局所平面近似。面の大きさは数 km なので十分) ----
  function projector(vs) {
    let lat0 = 0;
    vs.forEach(function (p) { lat0 += p[0]; });
    lat0 = vs.length ? lat0 / vs.length : 0;
    const MY = 110540, MX = 111320 * Math.cos(lat0 * Math.PI / 180);
    return function (p) { return [p[1] * MX, p[0] * MY]; };
  }

  function areaM2(vs) {
    if (!vs || vs.length < 3) return 0;
    const xy = projector(vs);
    let a = 0;
    for (let i = 0; i < vs.length; i++) {
      const p = xy(vs[i]), q = xy(vs[(i + 1) % vs.length]);
      a += p[0] * q[1] - q[0] * p[1];
    }
    return Math.abs(a / 2);
  }

  function perimeterM(vs) {
    if (!vs || vs.length < 2) return 0;
    let s = 0;
    for (let i = 0; i < vs.length; i++) s += Geo.havM(vs[i], vs[(i + 1) % vs.length]);
    return s;
  }

  // 隣り合わない辺どうしが交差するか(閉じた多角形として見る)
  function selfIntersects(vs) {
    const n = vs ? vs.length : 0;
    if (n < 4) return false;
    const xy = projector(vs);
    const P = vs.map(xy);
    const ccw = function (a, b, c) { return (c[1] - a[1]) * (b[0] - a[0]) > (b[1] - a[1]) * (c[0] - a[0]); };
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        if ((j + 1) % n === i || (i + 1) % n === j) continue;
        const a = P[i], b = P[(i + 1) % n], c = P[j], d = P[(j + 1) % n];
        if (ccw(a, c, d) !== ccw(b, c, d) && ccw(a, b, c) !== ccw(a, b, d)) return true;
      }
    }
    return false;
  }

  // 1つの面の問題点(画面に出す文言)。問題なければ null。vs は閉じていない [lat,lon] 列。
  function areaProblem(vs) {
    const n = vs ? vs.length : 0;
    if (n < 3) return "頂点が3点以上必要です(いまは " + n + " 点)";
    if (n > MAX_VERTICES) return "頂点が多すぎます(" + n + " 点。上限 " + MAX_VERTICES + " 点)";
    if (selfIntersects(vs)) return "外形が交差しています。頂点の順序を直してください";
    if (areaM2(vs) < MIN_AREA_M2) return "面積が小さすぎます(0.01 km² 以上にしてください)";
    return null;
  }

  // 既存 id を尊重しつつ、無い・重複しているものに prefix+連番を振る
  function assignIds(items, prefix, used) {
    const ids = items.map(function (it) {
      const id = str(it && it.id);
      if (id && !used[id]) { used[id] = true; return id; }
      return null;
    });
    let k = 1;
    return ids.map(function (id) {
      if (id) return id;
      while (used[prefix + k]) k++;
      used[prefix + k] = true;
      return prefix + k;
    });
  }

  // 使われていない次の id(画面でエリアや地点を追加するとき用)
  function nextId(prefix, usedIds) {
    const used = {};
    (usedIds || []).forEach(function (id) { used[id] = true; });
    let k = 1;
    while (used[prefix + k]) k++;
    return prefix + k;
  }

  // [lat,lon] 列 → 閉じた [lon,lat] リング(小数5桁。丸めで生じた連続重複は落とす)
  function toRing(vs) {
    const ring = [];
    (vs || []).forEach(function (p) {
      const c = [round5(p[1]), round5(p[0])];
      const last = ring[ring.length - 1];
      if (!last || last[0] !== c[0] || last[1] !== c[1]) ring.push(c);
    });
    if (ring.length > 1) {
      const a = ring[0], z = ring[ring.length - 1];
      if (a[0] === z[0] && a[1] === z[1]) ring.pop();
    }
    if (ring.length) ring.push(ring[0].slice()); // 閉じる
    return ring;
  }

  /**
   * 編集状態 → track-model(v:1)。
   *   opts = { event, areas: [{id?, name, vertices}], pois: [{id?, name, label, latlng}] }
   * SSエリアの id は SS1.. 、未指定の地点は P1.. を振る(全 feature で一意)。
   */
  function buildTrackModel(opts) {
    opts = opts || {};
    const areas = opts.areas || [];
    const pois = opts.pois || [];
    const used = {};
    const areaIds = assignIds(areas, "SS", used);
    const poiIds = assignIds(pois, "P", used);

    const tm = { v: 1, type: "FeatureCollection" };
    if (opts.event) tm.event = opts.event;
    tm.features = areas.map(function (a, i) {
      return {
        type: "Feature",
        properties: { id: areaIds[i], name: str(a.name) || areaIds[i], kind: "special" },
        geometry: { type: "Polygon", coordinates: [toRing(a.vertices)] },
      };
    }).concat(pois.map(function (p, i) {
      const props = { id: poiIds[i], name: str(p.name) || poiIds[i], kind: "poi" };
      const label = str(p.label).slice(0, LABEL_MAX);
      if (label) props.label = label;
      return {
        type: "Feature",
        properties: props,
        geometry: { type: "Point", coordinates: [round5(p.latlng[1]), round5(p.latlng[0])] },
      };
    }));
    return tm;
  }

  /**
   * track-model → 編集状態 { areas, pois }。
   * SSエリア(Polygon の special)が1つも無い(旧形式の LineString だけ等)なら null = 読み込まない。
   */
  function fromTrackModel(tm) {
    const feats = tm && Array.isArray(tm.features) ? tm.features : [];
    const areas = [], pois = [];
    feats.forEach(function (f) {
      const p = f && f.properties, g = f && f.geometry;
      if (!p || !g) return;
      if (p.kind === "special" && g.type === "Polygon" && Array.isArray(g.coordinates) && Array.isArray(g.coordinates[0])) {
        const vs = g.coordinates[0].map(function (c) { return [c[1], c[0]]; });
        const n = vs.length;
        if (n > 1 && vs[0][0] === vs[n - 1][0] && vs[0][1] === vs[n - 1][1]) vs.pop();
        areas.push({ id: str(p.id), name: str(p.name) || str(p.id), vertices: vs });
      } else if (p.kind === "poi" && g.type === "Point" && Array.isArray(g.coordinates)) {
        pois.push({
          id: str(p.id), name: str(p.name) || str(p.id), label: str(p.label).slice(0, LABEL_MAX),
          latlng: [g.coordinates[1], g.coordinates[0]],
        });
      }
    });
    if (areas.length === 0) return null;
    return { areas: areas, pois: pois };
  }

  /**
   * 保存前の検証 → { ok, errors }。
   * 構造(Geo.validateTrackModel。api/track.php と同じ判定)に、面の妥当性(交差・面積)と id の一意性を足す。
   */
  function validate(tm) {
    const errors = Geo.validateTrackModel(tm).slice();
    if (errors.length === 0) {
      const seen = {};
      tm.features.forEach(function (f, i) {
        const p = f.properties;
        if (seen[p.id]) errors.push("feature[" + i + "]: id が重複しています(" + p.id + ")");
        seen[p.id] = true;
        if (p.kind !== "special") return;
        const vs = f.geometry.coordinates[0].slice(0, -1).map(function (c) { return [c[1], c[0]]; });
        const msg = areaProblem(vs);
        if (msg) errors.push((p.name || p.id) + ": " + msg);
      });
    }
    return { ok: errors.length === 0, errors: errors };
  }

  return {
    MAX_VERTICES: MAX_VERTICES,
    WARN_VERTICES: WARN_VERTICES,
    MIN_AREA_M2: MIN_AREA_M2,
    areaM2: areaM2,
    perimeterM: perimeterM,
    selfIntersects: selfIntersects,
    areaProblem: areaProblem,
    nextId: nextId,
    buildTrackModel: buildTrackModel,
    fromTrackModel: fromTrackModel,
    validate: validate,
  };
})();

// Node(テストハーネス)からも使えるように
if (typeof module !== "undefined" && module.exports) module.exports = RallyCourseBuilder;
