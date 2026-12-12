// geo.js — track-model の検証と、SSエリア(粗いポリゴン)の内外判定(依存ゼロ)
//
// 保持するコース地理データは「SS を大まかに囲んだ面」と「地点(POI)」だけである。
// 走行ルート(経路の線形)は SS もリエゾンも持たない・作らない。区間判定は面の内外の2値で、
// コース進行距離や最近傍マッチは行わない(docs/design-constraints.md「SS の内外の判定」)。
// UIフレームワーク・Leafletに依存しない計算部品(node のテストからも require する)。

const LapGeo = (function () {
  "use strict";

  function havM(a, b) { // [lat,lon] 2点間の距離[m]
    const R = 6371000, rad = Math.PI / 180;
    const p1 = a[0] * rad, p2 = b[0] * rad;
    const dp = (b[0] - a[0]) * rad, dl = (b[1] - a[1]) * rad;
    const x = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(x));
  }

  // track-model バリデータ(JS側)。
  // api/lib/track_model.php の validate_track_model と同じ判定の二重実装。片方を変えたら必ずもう片方も変える。
  // 一致は harness/vectors/track-model.json の共有ベクタで検査する(node harness/track-model.mjs)。
  //   kind: "special" = SSエリア。Polygon・リング1本(穴なし)・閉じている・4〜200点
  //   kind: "poi"     = 地点(S / F / SP など)。Point
  // LineString は受け付けない(走行ルートを保持しないため)。頂点数の上限 200 は「粗い面」に留めるためのもの。
  const MAX_RING_POINTS = 200;
  function validateTrackModel(tm) {
    const errs = [];
    const isObj = function (x) { return x !== null && typeof x === "object"; };
    const isNum = function (x) { return typeof x === "number" && isFinite(x); };
    const isLonLat = function (c) {
      return Array.isArray(c) && c.length >= 2 && isNum(c[0]) && isNum(c[1])
        && c[0] >= -180 && c[0] <= 180 && c[1] >= -90 && c[1] <= 90;
    };
    if (!isObj(tm)) return ["track-model must be an object"];
    if (tm.v !== 1) errs.push("v must be 1");
    if (tm.type !== "FeatureCollection") errs.push("type must be FeatureCollection");
    if (!Array.isArray(tm.features) || tm.features.length === 0) {
      errs.push("features must be a non-empty array");
      return errs;
    }
    if (tm.features.length > 200) errs.push("too many features");
    let ss = 0;
    tm.features.forEach(function (f, i) {
      const p = isObj(f) ? f.properties : null, g = isObj(f) ? f.geometry : null;
      if (!isObj(p) || !isObj(g)) { errs.push("feature[" + i + "]: properties/geometry required"); return; }
      const kind = p.kind;
      if (typeof p.id !== "string" || p.id === "") errs.push("feature[" + i + "]: id required");
      if (kind === "special") {
        ss++;
        if (g.type !== "Polygon") { errs.push("feature[" + i + "]: geometry must be Polygon"); return; }
        const rings = g.coordinates;
        if (!Array.isArray(rings) || rings.length !== 1 || !Array.isArray(rings[0])) {
          errs.push("feature[" + i + "]: polygon must have exactly one ring");
          return;
        }
        const ring = rings[0];
        if (ring.length < 4) { errs.push("feature[" + i + "]: ring must have >= 4 points"); return; }
        if (ring.length > MAX_RING_POINTS) { errs.push("feature[" + i + "]: too many points"); return; }
        for (let j = 0; j < ring.length; j++) {
          if (!isLonLat(ring[j])) {
            errs.push("feature[" + i + "]: coordinates[" + j + "] must be [lon, lat] (WGS84)");
            return;
          }
        }
        const a = ring[0], z = ring[ring.length - 1];
        if (a[0] !== z[0] || a[1] !== z[1]) errs.push("feature[" + i + "]: ring must be closed");
      } else if (kind === "poi") {
        if (g.type !== "Point") { errs.push("feature[" + i + "]: geometry must be Point"); return; }
        if (!isLonLat(g.coordinates)) errs.push("feature[" + i + "]: coordinates must be [lon, lat] (WGS84)");
      } else {
        errs.push("feature[" + i + "]: kind must be special|poi");
      }
    });
    if (ss === 0) errs.push("at least one special (SS) area required");
    return errs;
  }

  // 点がリングの内側か(ray casting)。ring は [lat,lon] の配列(閉じていなくてよい)。
  function inRing(ring, lat, lon) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const yi = ring[i][0], xi = ring[i][1], yj = ring[j][0], xj = ring[j][1];
      if ((yi > lat) !== (yj > lat) && lon < (xj - xi) * (lat - yi) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }

  /**
   * track-model → コースモデル { areas, pois, areaAt }。
   *   areas: [{ id, name, ring: [[lat,lon], …] }]  SSエリア(リングは閉じ点を落としてある)
   *   pois:  [{ id, name, label, latlng: [lat,lon] }]  地点。互いに線で結ばない
   *   areaAt(lat, lon) → その点を含む SSエリア(無ければ null)
   * SSエリアが1つも取れない(旧形式の LineString だけ等)なら null を返す = コース未登録として扱う。
   */
  function buildCourse(tm) {
    const areas = [], pois = [];
    const feats = tm && Array.isArray(tm.features) ? tm.features : [];
    feats.forEach(function (f) {
      const p = f && f.properties, g = f && f.geometry;
      if (!p || !g) return;
      if (p.kind === "special" && g.type === "Polygon" && Array.isArray(g.coordinates) && Array.isArray(g.coordinates[0])) {
        const ring = g.coordinates[0].map(function (c) { return [c[1], c[0]]; });
        const n = ring.length;
        if (n > 1 && ring[0][0] === ring[n - 1][0] && ring[0][1] === ring[n - 1][1]) ring.pop();
        if (ring.length >= 3) areas.push({ id: p.id, name: p.name || p.id, ring: ring });
      } else if (p.kind === "poi" && g.type === "Point" && Array.isArray(g.coordinates)) {
        pois.push({
          id: p.id, name: p.name || p.id,
          label: typeof p.label === "string" && p.label !== "" ? p.label.slice(0, 3) : "●", // 地図バッジの短い文字(S / F / SP など)
          latlng: [g.coordinates[1], g.coordinates[0]],
        });
      }
    });
    if (areas.length === 0) return null;

    function areaAt(lat, lon) {
      for (let i = 0; i < areas.length; i++) {
        if (inRing(areas[i].ring, lat, lon)) return areas[i];
      }
      return null;
    }

    return { areas: areas, pois: pois, areaAt: areaAt };
  }

  return { havM: havM, inRing: inRing, buildCourse: buildCourse, validateTrackModel: validateTrackModel, MAX_RING_POINTS: MAX_RING_POINTS };
})();

// Node(リプレイ/テストツール)からも使えるように
if (typeof module !== "undefined" && module.exports) module.exports = LapGeo;
