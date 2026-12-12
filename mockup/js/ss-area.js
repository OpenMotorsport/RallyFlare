// ss-area.js — SS区間の「大まかなエリア」(ポリゴン)
//
// 対策後モックが保持する【唯一のコース地理データ】である。
// 走行ルート(経路の線形)は、リエゾンもSSも一切保持しない。
//
// 判定はこの面の内外だけで行う:
//   エリア内 = SS区間    エリア外 = SS区間ではない(それ以上は区分しない)
//
// 頂点14点・面積 1.67km²・SS実延長 5.6km に対して幅およそ400mの粗い面。
// 粗いことは実装上の妥協ではなく設計意図であり、精度を上げて道路形状をなぞると
// 「走行ルート」に近づく。docs/design-constraints.md「エリアの粗さ」。
//
// 粗さの代償: SSの前後およそ1km(SSへ向かう一般道)と、エリア内に含まれる一般道が
// 「SS内」として扱われる。その区間は速度監視の対象外になり、停止はSS内停止として
// 通知される。運用上はこれで足りるという前提に立っている。
//
// 座標は [lat, lon] (WGS84)。© OpenStreetMap contributors (ODbL) に由来する
// 下見走行の軌跡から生成したが、生成後は軌跡を保持しない。

const SS_AREA = {
  id: "SS1",
  name: "SS1 雁峰・棚山",
  polygon: [
    [34.92287, 137.49336], [34.92467, 137.49994], [34.92602, 137.50048], [34.92467, 137.51199],
    [34.92557, 137.51528], [34.92871, 137.51582], [34.92916, 137.51254], [34.93275, 137.51254],
    [34.93680, 137.50925], [34.93859, 137.50432], [34.93590, 137.50268], [34.93141, 137.50541],
    [34.92781, 137.49391], [34.92557, 137.49172],
  ],
};

// ---- POI(地点) --------------------------------------------------------
// SSスタート / SSフィニッシュ / サービスパークの3点。カーナビのコンビニ・GSの
// アイコンと同じ性質の地点情報であり、経路(走行ルート)ではない。
//
// 【守ること】点を線で結ばない。リエゾンの経由点を順に並べて経路を点列で再現しない。
// 点が連なって線形を示した時点で「走行ルートを地図情報として生成」に近づく。
// 座標は登録時に確定した固定値で、コースの座標列から実行時に導出しない。
//
// tone は見分けやすさのための色分け(SS関連=橙 / 運営拠点=藍)。
// 運営拠点は対策前は灰(#52514e)だったが、対策後は車両ピンがその灰を使うため
// 地図上で紛れる。POI と車両を確実に見分けるために藍へ振ってある(灰へ戻さないこと)。
// 色に意味を持たせない制約(docs/design-constraints.md 条件2)は**競技車両のピン**に
// ついてのものであり、固定地点には及ばない。対策前と同じ色分けをそのまま使う。
const POIS = [
  { id: "SP", name: "サービスパーク", label: "SP", tone: "base", latlng: [34.93918, 137.54236] },
  { id: "SS1-S", name: "SS1 スタート", label: "S", tone: "ss", latlng: [34.92481, 137.49391] },
  { id: "SS1-F", name: "SS1 フィニッシュ", label: "F", tone: "ss", latlng: [34.92755, 137.51373] },
];

// 面のおおよその中心(ラベル配置用)
const SS_AREA_CENTER = (function () {
  const p = SS_AREA.polygon;
  return [
    p.reduce(function (s, q) { return s + q[0]; }, 0) / p.length,
    p.reduce(function (s, q) { return s + q[1]; }, 0) / p.length,
  ];
})();

// 点が SS エリア内か(ray casting)。latlng は [lat, lon]。
function inSsArea(latlng) {
  const p = SS_AREA.polygon;
  let inside = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const yi = p[i][0], xi = p[i][1], yj = p[j][0], xj = p[j][1];
    if ((yi > latlng[0]) !== (yj > latlng[0]) &&
        latlng[1] < (xj - xi) * (latlng[0] - yi) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

// 対策版の track-model。SSエリアの Polygon 1件 + POI の Point 3件。
// 対策前にあった L1/L2(kind: liaison, speedLimitKph: 60)の LineString は存在しない。
const TRACK_MODEL_AREA = {
  v: 1,
  type: "FeatureCollection",
  event: "DEMO26",
  features: [
    {
      type: "Feature",
      properties: { id: SS_AREA.id, name: "雁峰・棚山", kind: "special" },
      geometry: {
        type: "Polygon",
        coordinates: [SS_AREA.polygon.map(function (p) { return [p[1], p[0]]; })
          .concat([[SS_AREA.polygon[0][1], SS_AREA.polygon[0][0]]])],
      },
    },
  ].concat(POIS.map(function (p) {
    return {
      type: "Feature",
      properties: { id: p.id, name: p.name, kind: "poi" },
      geometry: { type: "Point", coordinates: [p.latlng[1], p.latlng[0]] },
    };
  })),
};
