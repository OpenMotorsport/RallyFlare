// course-setup-after.js — コース登録画面(対策後モック)
//
// 対策前(course-setup.js)は、下見走行の軌跡を読み込み、その上をクリックして
// SS / リエゾンに切り分け、リエゾンごとに制限速度を入力する画面だった。
// つまり「走行ルートそのもの」と「区間ごとの制限速度」を登録していた。
//
// 対策後に登録するのはこの2つだけである。
//   ・SSを大まかに囲んだ面(ポリゴン)ひとつ
//   ・SSエリア外に一律で適用する速度基準ひとつ
// 軌跡もリエゾン区間も持たない。だからこの画面は course-data.js を読み込まない。
(function () {
  "use strict";

  const $ = function (id) { return document.getElementById(id); };

  // ---- 状態 ----------------------------------------------------------------
  let vertices = SS_AREA.polygon.map(function (p) { return p.slice(); }); // [lat,lon][]
  let areaName = SS_AREA.name;
  const vtxMarkers = [];
  // POI(地点)。線で結ばない — 結ぶと経路(走行ルート)に近づく。
  const pois = POIS.map(function (p) { return { id: p.id, name: p.name, label: p.label, tone: p.tone, latlng: p.latlng.slice() }; });

  // ---- 地図 ----------------------------------------------------------------
  const map = L.map("map", { zoomSnap: 0.25 });
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 18,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(map);

  const poly = L.polygon([], {
    color: "#b34a1a", weight: 2, opacity: 0.8, dashArray: "6 4",
    fillColor: "#eb6834", fillOpacity: 0.12, interactive: false,
  }).addTo(map);

  // ---- 幾何(局所平面近似) --------------------------------------------------
  const rad = Math.PI / 180;
  const lat0 = vertices.length ? vertices[0][0] : 35;
  const MY = 110540, MX = 111320 * Math.cos(lat0 * rad);
  function toXY(p) { return [p[1] * MX, p[0] * MY]; }

  function areaM2(vs) {
    if (vs.length < 3) return 0;
    let a = 0;
    for (let i = 0; i < vs.length; i++) {
      const p = toXY(vs[i]), q = toXY(vs[(i + 1) % vs.length]);
      a += p[0] * q[1] - q[0] * p[1];
    }
    return Math.abs(a / 2);
  }
  function perimeterM(vs) {
    if (vs.length < 2) return 0;
    let s = 0;
    for (let i = 0; i < vs.length; i++) {
      const p = toXY(vs[i]), q = toXY(vs[(i + 1) % vs.length]);
      s += Math.hypot(q[0] - p[0], q[1] - p[1]);
    }
    return s;
  }
  function selfIntersects(vs) {
    const n = vs.length;
    if (n < 4) return false;
    const P = vs.map(toXY);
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

  // ---- track-model の生成 ---------------------------------------------------
  function round5(v) { return Math.round(v * 1e5) / 1e5; }

  function buildTrackModel() {
    const ring = vertices.map(function (p) { return [round5(p[1]), round5(p[0])]; });
    if (ring.length) ring.push(ring[0].slice()); // 閉じる
    return {
      v: 1,
      type: "FeatureCollection",
      event: "DEMO26",
      features: [
        {
          type: "Feature",
          properties: { id: "SS1", name: areaName, kind: "special" },
          geometry: { type: "Polygon", coordinates: [ring] },
        },
      ].concat(pois.map(function (p) {
        return {
          type: "Feature",
          properties: { id: p.id, name: p.name, kind: "poi" },
          geometry: { type: "Point", coordinates: [round5(p.latlng[1]), round5(p.latlng[0])] },
        };
      })),
    };
  }

  function validate() {
    if (vertices.length < 3) return { ok: false, msg: "頂点が3点以上必要です(いまは " + vertices.length + " 点)" };
    if (selfIntersects(vertices)) return { ok: false, msg: "外形が交差しています。頂点の順序を直してください" };
    const km2 = areaM2(vertices) / 1e6;
    if (km2 < 0.01) return { ok: false, msg: "面積が小さすぎます" };
    return { ok: true, msg: "OK — SSエリア1件。走行ルート・リエゾン区間は含まれていません" };
  }

  // ---- 描画 ----------------------------------------------------------------
  function clearMarkers() {
    vtxMarkers.splice(0).forEach(function (m) { map.removeLayer(m); });
  }

  function drawMarkers() {
    clearMarkers();
    vertices.forEach(function (p, i) {
      const m = L.marker(p, {
        icon: L.divIcon({ className: "vtx-marker", html: "", iconSize: [16, 16], iconAnchor: [8, 8] }),
        draggable: true,
        zIndexOffset: 500,
      }).addTo(map);
      m.bindTooltip("ドラッグで移動 / クリックで削除", { direction: "top", offset: [0, -10] });
      m.on("drag", function (e) {
        const ll = e.target.getLatLng();
        vertices[i] = [ll.lat, ll.lng];
        poly.setLatLngs(vertices);
      });
      m.on("dragend", render);
      m.on("click", function () {
        vertices.splice(i, 1);
        render();
      });
      vtxMarkers.push(m);
    });
  }

  // POI マーカーは一度だけ作り、ドラッグで移動できるようにする(削除・追加はしない)
  pois.forEach(function (p) {
    const m = L.marker(p.latlng, {
      icon: L.divIcon({ className: "poi-badge-edit tone-" + p.tone, html: p.label, iconSize: [20, 20], iconAnchor: [10, 10] }),
      draggable: true,
      zIndexOffset: 400,
    }).addTo(map);
    m.bindTooltip(p.name + "(ドラッグで移動)", { direction: "top", offset: [0, -12] });
    m.on("drag", function (e) { p.latlng = [e.target.getLatLng().lat, e.target.getLatLng().lng]; });
    m.on("dragend", render);
  });

  function render() {
    poly.setLatLngs(vertices);
    drawMarkers();

    const km2 = areaM2(vertices) / 1e6;
    const km = perimeterM(vertices) / 1000;
    $("sections").innerHTML =
      "<div class='sec-row special'>" +
        "<span class='bar'></span>" +
        "<span class='sec-main'>" +
          "<span class='sec-name'>" +
            "<input type='text' id='name-input' value='" + areaName.replace(/"/g, "&quot;") + "'>" +
            "<span class='sec-kind'>SS(停止監視)</span>" +
          "</span>" +
          "<span class='sec-len'>頂点 " + vertices.length + " 点</span>" +
        "</span>" +
      "</div>";
    const nameInput = $("name-input");
    if (nameInput) {
      nameInput.addEventListener("change", function () { areaName = this.value || "SS"; render(); });
    }

    $("area-stat").innerHTML = (vertices.length >= 3
      ? "面積 <b>" + km2.toFixed(2) + " km²</b> ／ 外周 <b>" + km.toFixed(1) + " km</b>" +
        "<br>粗いままで構いません。細かくすると道路形状に近づきます。"
      : "頂点を3点以上置いてください。") +
      "<br>POI <b>" + pois.length + " 点</b>(" + pois.map(function (p) { return p.label; }).join(" / ") +
      ")— 地点情報。線で結ばない。";

    const tm = buildTrackModel();
    $("json-preview").textContent = JSON.stringify(tm, null, 1);
    $("json-full").value = JSON.stringify(tm, null, 1);

    const v = validate();
    const vl = $("validate-line");
    vl.textContent = v.msg;
    vl.className = v.ok ? "ok" : "ng";
  }

  // ---- 操作 ----------------------------------------------------------------
  map.on("click", function (e) {
    vertices.push([e.latlng.lat, e.latlng.lng]);
    render();
  });

  $("btn-undo").addEventListener("click", function () {
    if (!vertices.length) return;
    vertices.pop();
    render();
  });
  $("btn-clear").addEventListener("click", function () {
    vertices = [];
    render();
    toast("クリアしました。地図をクリックして囲んでください");
  });
  $("btn-demo").addEventListener("click", function () {
    vertices = SS_AREA.polygon.map(function (p) { return p.slice(); });
    areaName = SS_AREA.name;
    render();
    map.fitBounds(poly.getBounds().pad(0.25));
  });
  $("btn-full").addEventListener("click", function () {
    $("json-full").hidden = !$("json-full").hidden;
  });
  $("btn-copy").addEventListener("click", function () {
    const txt = $("json-full").value;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(txt).then(
        function () { toast("track-model JSON をコピーしました"); },
        function () { $("json-full").hidden = false; toast("コピーできない環境です — 全文表示から手動でコピーしてください"); }
      );
    } else {
      $("json-full").hidden = false;
      toast("全文表示から手動でコピーしてください");
    }
  });
  $("btn-save").addEventListener("click", function () {
    const v = validate();
    if (!v.ok) { toast(v.msg); return; }
    const lim = Number($("limit-input").value), hold = Number($("hold-input").value);
    toast("保存しました(モック)— SSエリア1件 + SSエリア外の速度基準 " + lim + "km/h / " + hold + "秒");
  });

  [$("limit-input"), $("hold-input")].forEach(function (input) {
    input.addEventListener("change", function () {
      toast("この2つの数値は全体でひとつです(区間ごとの制限速度は持ちません)");
    });
  });

  // ---- トースト -------------------------------------------------------------
  let toastTimer = null;
  function toast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, 3000);
  }

  // ---- 初期表示 -------------------------------------------------------------
  render();
  map.fitBounds(poly.getBounds().pad(0.25));
})();
