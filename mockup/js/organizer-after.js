// organizer-after.js — 対策後モックの管制コンソールUI(Leaflet依存はこのファイルに閉じる)
//
// organizer.js からの変更点は5つ。いずれも「地図でどう見せるか」だけを変えている。
//
//  1. コース(走行ルート)を描かない。地図に載るのは SS の粗いエリア1枚と車両ピンだけ
//  2. 車両ピンに状態を持たせない。色・形で走行/停止/電波/速度を表さない
//  3. 選択中であることだけをリングで示す。どの車両でも選択できる
//  4. 地図の吹き出しを廃止し、詳細は右パネル(地図の外)に出す
//  5. 速度の推移は右パネルのグラフで示す。地図には、グラフで押した時刻の位置を1点だけ出す
//     (走行軌跡を線や点列で描かない。速度を地図上の色で表さない)
//
// 検知・一覧・アラート・通知の中身は対策前と同じ。減っているのは表示だけである。
(function () {
  "use strict";

  const el = function (id) { return document.getElementById(id); };

  // ---- 地図 ------------------------------------------------------------
  const map = L.map("map", { zoomSnap: 0.25 });
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 18,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(map);

  // 唯一のコース地理データ。線ではなく面で、道路形状はなぞらない。
  const areaLayer = L.polygon(SS_AREA.polygon, {
    color: "#b34a1a", weight: 2, opacity: 0.75, dashArray: "6 4",
    fillColor: "#eb6834", fillOpacity: 0.10, interactive: false,
  }).addTo(map);

  L.marker(SS_AREA_CENTER, {
    icon: L.divIcon({ className: "ss-area-label", html: SS_AREA.name + " エリア", iconAnchor: [-6, 6] }),
    interactive: false,
  }).addTo(map);

  // POI(地点)。互いに線で結ばない — 結ぶと経路(走行ルート)に近づく。
  POIS.forEach(function (p) {
    L.marker(p.latlng, {
      icon: L.divIcon({ className: "poi-badge tone-" + p.tone, html: p.label, iconSize: [20, 20], iconAnchor: [10, 10] }),
      zIndexOffset: -100,
    }).addTo(map).bindTooltip(p.name, { direction: "top", offset: [0, -10] });
  });

  map.fitBounds(areaLayer.getBounds().pad(0.35));

  // ---- 車両ピン(状態を持たない) ----------------------------------------
  const markers = {}; // carNo -> L.marker
  let selected = null;
  let forceUi = false; // 次フレームで右パネル等を即時更新する

  CARS.forEach(function (c) {
    const m = L.marker([0, 0], {
      icon: L.divIcon({ className: "car-pin", html: String(c.no), iconSize: [26, 26], iconAnchor: [13, 13] }),
    });
    m.on("click", function () { select(c.no, true); });
    m.addTo(map);
    markers[c.no] = m;
  });

  function applyPinClasses() {
    CARS.forEach(function (c) {
      const iconEl = markers[c.no].getElement();
      if (!iconEl) return;
      const cls = "car-pin" + (selected === c.no ? " sel" : "");
      if (iconEl.dataset.cls !== cls) {
        iconEl.dataset.cls = cls;
        iconEl.className = "leaflet-marker-icon leaflet-zoom-animated leaflet-interactive " + cls;
      }
      markers[c.no].setZIndexOffset(selected === c.no ? 1000 : 0);
    });
  }

  function select(no, pan) {
    if (picked && picked.carNo !== no) clearPick(); // 別の車の「過去の位置」を地図に残さない
    selected = no;
    applyPinClasses();
    if (pan && markers[no] !== undefined) map.panTo(markers[no].getLatLng());
    uiNow(); // 右パネルの更新を次の描画周期まで待たずに反映する(押しても無反応に見えるため)
  }

  // 選択解除。行の再クリックでのトグルにはしない —
  // 選択中の車へ地図を戻したくて同じ行を押す操作が普通にあるため。
  function deselect() {
    selected = null;
    clearPick();
    applyPinClasses();
    uiNow();
  }

  // 選択まわりの表示(一覧の枠・選択中パネル・速度グラフ)をその場で描き直す。
  function uiNow() {
    const st = SimEngine.state();
    renderCarList(st);
    renderSelected(st);
    chartKey = "";
    renderChart(st);
  }

  // ---- UI要素 ------------------------------------------------------------
  el("event-name").textContent = EVENT.name;

  function fmtSec(s) {
    const m = Math.floor(s / 60), r = Math.floor(s % 60);
    return m > 0 ? m + ":" + String(r).padStart(2, "0") : r + "秒";
  }

  const STATUS_LABEL = {
    "running": "走行", "stopped": "停止", "stopped-ok": "停止・OK",
    "sos": "SOS", "lost": "未受信",
  };

  // ---- 車両リスト ---------------------------------------------------------
  function badgeHtml(c) {
    if (c.status === "sos") return "<span class='badge st-sos'><span class='dot'>!</span>SOS</span>";
    if (c.status === "stopped") return "<span class='badge st-stopped'><span class='dot'></span>停止</span>";
    if (c.status === "stopped-ok") return "<span class='badge st-stopped-ok'><span class='dot'></span>停止・OK</span>";
    if (c.status === "lost") return "<span class='badge st-lost'><span class='dot'></span>未受信</span>";
    if (c.speeding && c.speeding.ongoing) return "<span class='badge st-speeding'><span class='dot'></span>速度超過</span>";
    return "<span class='badge st-running'><span class='dot'></span>走行</span>";
  }

  // 行の DOM は作り直さず使い回す。innerHTML で毎回入れ替えると、押している最中に
  // 行が差し替わって click が成立せず「クリックしても反応しない」が頻発する
  // (mousedown と mouseup の対象が別ノードになるため)。appendChild は既存ノードの
  // 移動なので、並び替えても押下中の行は同一ノードのまま残る。
  const rowNodes = new Map(); // carNo -> { tr, td: [...] }

  function getRow(no) {
    let r = rowNodes.get(no);
    if (r) return r;
    const tr = document.createElement("tr");
    tr.dataset.no = String(no);
    const td = [];
    for (let i = 0; i < 6; i++) {
      const c = document.createElement("td");
      if (i === 0) c.className = "no mono";
      else if (i === 2 || i === 4 || i === 5) c.className = "num mono";
      tr.appendChild(c);
      td.push(c);
    }
    r = { tr: tr, td: td, cache: [] };
    rowNodes.set(no, r);
    return r;
  }

  function setCell(r, i, html, isHtml) {
    if (r.cache[i] === html) return;
    r.cache[i] = html;
    if (isHtml) r.td[i].innerHTML = html;
    else r.td[i].textContent = html;
  }

  function renderCarList(state) {
    const sorted = state.cars.slice().sort(function (a, b) {
      return (b.level - a.level) || (a.no - b.no);
    });
    const body = el("carlist-body");
    sorted.forEach(function (c, i) {
      const r = getRow(c.no);
      let cls = "";
      if (c.status === "sos") cls = "row-sos";
      else if (c.status === "stopped" || (c.speeding && c.speeding.ongoing)) cls = "row-warn";
      else if (c.status === "lost") cls = "row-lost";
      if (selected === c.no) cls += (cls ? " " : "") + "sel";
      if (r.tr.className !== cls) r.tr.className = cls;
      setCell(r, 0, String(c.no));
      setCell(r, 1, badgeHtml(c), true);
      setCell(r, 2, c.status === "lost" ? "–" : String(Math.round(c.spdKph)));
      setCell(r, 3, c.zone);
      setCell(r, 4, Math.round(c.lastFixAgo) + "s");
      setCell(r, 5, c.stopSec !== null ? fmtSec(c.stopSec) : "–");
      // 位置が変わった行だけ動かす(毎回 appendChild すると押下中に足元が動く)
      if (body.children[i] !== r.tr) body.insertBefore(r.tr, body.children[i] || null);
    });
    el("car-count").textContent = state.cars.length + "台";
  }

  // 選択は【押した瞬間】に確定する。離す時まで待つと、再描画で並びが変わったり
  // 選択パネルが開いて欄がずれたりして、指の下が別の行(や欄の外)になり取りこぼす。
  // 車両選択は取り消しの効く無害な操作なので、押下時確定でよい。
  el("carlist-body").addEventListener("pointerdown", function (ev) {
    const tr = ev.target.closest("tr");
    if (!tr) return;
    const no = Number(tr.dataset.no);
    if (!Number.isNaN(no)) select(no, true);
  });

  // ---- 選択中の車両(地図の吹き出しの代わり) ------------------------------
  function renderSelected(state) {
    const c = selected === null ? null : state.cars.find(function (x) { return x.no === selected; });
    el("sel-empty").hidden = !!c;
    el("sel-body").className = c ? "on" : "";
    el("sel-clear").hidden = !c;
    if (!c) return;
    el("sel-no").textContent = "#" + c.no;
    el("sel-crew").textContent = c.crew;
    el("sel-status").textContent = STATUS_LABEL[c.status] +
      (c.speeding && c.speeding.ongoing ? "(速度超過中)" : "");
    el("sel-speed").textContent = c.status === "lost" ? "– (未受信)" : Math.round(c.spdKph) + " km/h";
    el("sel-zone").textContent = c.zone;
    el("sel-fix").textContent = Math.round(c.lastFixAgo) + " 秒前";
    el("sel-stop").textContent = c.stopSec !== null ? fmtSec(c.stopSec) : "–";
  }

  el("sel-clear").addEventListener("click", deselect);

  // ---- 速度グラフ(地図の外)と、押した時刻の位置1点 ----------------------------
  // 走行軌跡を地図に描く代わりの見せ方。守ること:
  //  - グラフに出すのは SSエリア外の区間だけ(速度監視の対象がそこだけ)
  //  - 地図に出すのは「グラフで押した時刻の位置」1点だけ。並べない・線で結ばない
  //  - その1点に速度や状態の色を付けない(速度の表現はグラフ側だけ)
  const CH = { x0: 30, x1: 312, y0: 8, y1: 96, winSec: 120, maxKph: 100 };
  const chartEl = el("spd-chart");
  let picked = null;      // { carNo, t } — グラフで押した時刻
  let histMarker = null;  // 地図上の1点
  let chartWin = null;    // 直近に描いた時間窓 { t0, t1 }
  let chartKey = "";

  function chX(t, w) { return CH.x0 + (t - w.t0) / (w.t1 - w.t0) * (CH.x1 - CH.x0); }
  function chY(kph) { return CH.y1 - Math.min(kph, CH.maxKph) / CH.maxKph * (CH.y1 - CH.y0); }

  function clearPick() {
    picked = null;
    if (histMarker) { map.removeLayer(histMarker); histMarker = null; }
    forceUi = true;
  }

  function renderChart(state) {
    if (selected === null) { chartKey = ""; return; }
    if (picked && (picked.carNo !== selected || state.t < picked.t)) clearPick(); // 車の切替・デモの巻き戻し
    const R = SimEngine.RULES;
    const step = DEMO.fixIntervalSec;
    const t0 = Math.max(0, state.t - CH.winSec);
    const w = { t0: t0, t1: t0 + CH.winSec };
    chartWin = w;
    const hist = SimEngine.history(selected, state.t).filter(function (f) { return f.t >= w.t0 - step && f.t <= w.t1; });

    const key = selected + "|" + Math.floor(state.t) + "|" + hist.length + "|" + (picked ? picked.t : "");
    if (key === chartKey) return;
    chartKey = key;

    let s = "";
    // 10秒ごとの目盛り線と、30秒ごとの時刻
    for (let t = Math.ceil(w.t0 / 10) * 10; t <= w.t1; t += 10) {
      const x = chX(t, w).toFixed(1);
      s += "<line x1='" + x + "' y1='" + CH.y0 + "' x2='" + x + "' y2='" + CH.y1 + "' stroke='#e6e5df' stroke-width='1'/>";
      if (t % 30 === 0) s += "<text x='" + x + "' y='" + (CH.y1 + 11) + "' text-anchor='middle'>" + SimEngine.clockStr(t).slice(3) + "</text>";
    }
    [0, 60, 100].forEach(function (k) {
      s += "<text x='" + (CH.x0 - 4) + "' y='" + (chY(k) + 3) + "' text-anchor='end'>" + k + "</text>";
    });
    s += "<line x1='" + CH.x0 + "' y1='" + CH.y1 + "' x2='" + CH.x1 + "' y2='" + CH.y1 + "' stroke='#52514e' stroke-width='1'/>";
    s += "<line x1='" + CH.x0 + "' y1='" + CH.y0 + "' x2='" + CH.x0 + "' y2='" + CH.y1 + "' stroke='#52514e' stroke-width='1'/>";

    // SSエリア内だった時間帯は速度を出さず、帯で「対象外」とだけ示す
    hist.forEach(function (f) {
      if (!f.inSs) return;
      const xa = Math.max(CH.x0, chX(f.t - step / 2, w)), xb = Math.min(CH.x1, chX(f.t + step / 2, w));
      if (xb > xa) s += "<rect x='" + xa.toFixed(1) + "' y='" + CH.y0 + "' width='" + (xb - xa).toFixed(1) + "' height='" + (CH.y1 - CH.y0) + "' fill='#eceae4'/>";
    });

    // SSエリア外の連続区間ごとに折れ線を描く(受信が途切れた所でも切る)
    const runs = [];
    let run = null, prevT = null;
    hist.forEach(function (f) {
      if (f.inSs || (prevT !== null && f.t - prevT > step * 1.5)) run = null;
      if (!f.inSs) {
        if (!run) { run = []; runs.push(run); }
        run.push(f);
      }
      prevT = f.t;
    });
    const yLim = chY(R.speedLimitKph);
    s += "<clipPath id='spd-over'><rect x='" + CH.x0 + "' y='" + CH.y0 + "' width='" + (CH.x1 - CH.x0) + "' height='" + (yLim - CH.y0).toFixed(1) + "'/></clipPath>";
    s += "<clipPath id='spd-plot'><rect x='" + CH.x0 + "' y='" + CH.y0 + "' width='" + (CH.x1 - CH.x0) + "' height='" + (CH.y1 - CH.y0) + "'/></clipPath>";
    runs.forEach(function (r) {
      const pts = r.map(function (f) { return chX(f.t, w).toFixed(1) + "," + chY(f.spdKph).toFixed(1); });
      if (r.length > 1) {
        // 基準を超えた部分だけを塗る(基準線より上でクリップ)
        s += "<polygon clip-path='url(#spd-over)' fill='#eb6834' fill-opacity='0.28' points='" +
          chX(r[0].t, w).toFixed(1) + "," + yLim.toFixed(1) + " " + pts.join(" ") + " " +
          chX(r[r.length - 1].t, w).toFixed(1) + "," + yLim.toFixed(1) + "'/>";
        s += "<polyline clip-path='url(#spd-plot)' fill='none' stroke='#0b0b0b' stroke-width='1.8' stroke-linejoin='round' points='" + pts.join(" ") + "'/>";
      } else {
        s += "<circle cx='" + chX(r[0].t, w).toFixed(1) + "' cy='" + chY(r[0].spdKph).toFixed(1) + "' r='1.8' fill='#0b0b0b'/>";
      }
    });
    s += "<line x1='" + CH.x0 + "' y1='" + yLim.toFixed(1) + "' x2='" + CH.x1 + "' y2='" + yLim.toFixed(1) + "' stroke='#c2410c' stroke-width='1' stroke-dasharray='5 3'/>";
    s += "<text x='" + (CH.x1 - 2) + "' y='" + (yLim - 3).toFixed(1) + "' text-anchor='end' style='fill:#c2410c;font-weight:700'>基準 " + R.speedLimitKph + "km/h</text>";
    if (!runs.length) s += "<text x='" + ((CH.x0 + CH.x1) / 2) + "' y='" + ((CH.y0 + CH.y1) / 2) + "' text-anchor='middle'>この時間帯は SSエリア内(速度は表示しません)</text>";

    // 押した時刻の印
    if (picked && picked.t >= w.t0 && picked.t <= w.t1) {
      const x = chX(picked.t, w).toFixed(1);
      s += "<line x1='" + x + "' y1='" + CH.y0 + "' x2='" + x + "' y2='" + CH.y1 + "' stroke='#0b0b0b' stroke-width='1.2'/>";
      s += "<rect x='" + (x - 4.5) + "' y='" + (chY(picked.spdKph) - 4.5).toFixed(1) + "' width='9' height='9' fill='#ffd24a' stroke='#0b0b0b' stroke-width='1.6' transform='rotate(45 " + x + " " + chY(picked.spdKph).toFixed(1) + ")'/>";
    }
    chartEl.innerHTML = s;

    el("spd-clear").hidden = !picked;
    el("spd-read").innerHTML = picked
      ? "<b>" + SimEngine.clockStr(picked.t) + "</b> の速度 <b>" + Math.round(picked.spdKph) + " km/h</b> — この時刻の位置を地図に ◆ で表示中(1点のみ)"
      : (el("spd-read").dataset.msg || "グラフを押すと、その時刻の位置を地図に1点だけ表示します。");
    el("spd-read").dataset.msg = "";
  }

  // 押した結果は次の描画周期(最大300ms)を待たず、その場でグラフと読み出しに反映する。
  function refreshChartNow() { chartKey = ""; renderChart(SimEngine.state()); }

  // 押した瞬間に確定する(車両一覧・アラートと同じ理由)。svg 要素自体は作り直さないので取りこぼさない。
  chartEl.addEventListener("pointerdown", function (ev) {
    if (selected === null || !chartWin) return;
    ev.preventDefault();
    const box = chartEl.getBoundingClientRect();
    const vx = (ev.clientX - box.left) / box.width * 320;
    if (vx < CH.x0 - 4 || vx > CH.x1 + 4) return;
    const t = chartWin.t0 + (vx - CH.x0) / (CH.x1 - CH.x0) * (chartWin.t1 - chartWin.t0);
    const step = DEMO.fixIntervalSec;
    let best = null;
    SimEngine.history(selected).forEach(function (f) {
      if (Math.abs(f.t - t) <= step * 0.75 && (!best || Math.abs(f.t - t) < Math.abs(best.t - t))) best = f;
    });
    if (!best || best.inSs) {
      // SSエリア内・未受信の時刻は、位置も出さない
      clearPick();
      el("spd-read").dataset.msg = best ? "その時刻は SSエリア内のため、位置は表示しません。" : "その時刻の記録はありません。";
      refreshChartNow();
      return;
    }
    picked = { carNo: selected, t: best.t, spdKph: best.spdKph };
    const icon = L.divIcon({
      className: "hist-point", iconSize: [18, 18], iconAnchor: [9, 9],
      html: "<i></i><span>#" + selected + " " + SimEngine.clockStr(best.t) + " の位置</span>",
    });
    // 既存の1点を置き換える。複数を同時に出さない(並べると経路の再現になる)。
    if (histMarker) map.removeLayer(histMarker);
    histMarker = L.marker(best.latlng, { icon: icon, interactive: false, zIndexOffset: 900 }).addTo(map);
    map.panTo(best.latlng);
    refreshChartNow();
  });
  el("spd-clear").addEventListener("click", function () { clearPick(); refreshChartNow(); });

  // ---- アラートフィード ----------------------------------------------------
  const LV_ICON = { sos: "🆘", critical: "🔴", warn: "🟡", caution: "🟠", info: "ℹ️", ok: "✅" };
  const feedEl = el("alert-feed");
  const feedNodes = new Map();
  const seenKeys = new Set();

  function alertKey(a) { return a.t.toFixed(1) + "|" + a.carNo + "|" + a.title; }

  function renderFeed(state) {
    const present = new Set();
    const ordered = [];
    state.alerts.forEach(function (a) {
      const key = alertKey(a);
      present.add(key);
      let entry = feedNodes.get(key);
      if (!entry) {
        const node = document.createElement("div");
        node.className = "alert lv-" + a.level + (seenKeys.has(key) ? "" : " fresh");
        node.dataset.car = String(a.carNo); // クリックは feedEl 側で委譲して拾う
        node.innerHTML =
          "<div class='a-clock mono'>" + a.clock + "</div>" +
          "<div class='a-head'><span class='a-icon'>" + (LV_ICON[a.level] || "") + "</span>#" + a.carNo + " " + a.title + "</div>" +
          "<div class='a-text'></div>" +
          (a.proto ? "<details><summary>実装時の送信メッセージ(telemetry-proto)</summary><pre></pre></details>" : "");
        if (a.proto) node.querySelector("pre").textContent = a.proto;
        entry = { node: node, textEl: node.querySelector(".a-text") };
        feedNodes.set(key, entry);
        seenKeys.add(key);
      }
      entry.textEl.textContent = a.text;
      ordered.push(entry.node);
    });
    // 消えたアラート(リセット・ループ時)を先に外す — あとの位置合わせで添字がずれないように
    feedNodes.forEach(function (entry, key) {
      if (!present.has(key)) { entry.node.remove(); feedNodes.delete(key); }
    });
    // 位置が変わったノードだけ動かす。毎回 appendChild で全ノードを動かすと、
    // 新しいアラートが上に入るたびに押下中の帯が足元から動いてクリックが成立しない。
    ordered.forEach(function (node, i) {
      if (feedEl.children[i] !== node) feedEl.insertBefore(node, feedEl.children[i] || null);
    });
  }

  // アラート帯のクリックは feedEl へ委譲する(帯の並びが変わってもノード単位の
  // リスナーを取りこぼさない)。車両一覧と同じく押した瞬間に確定する。
  function alertCarAt(target) {
    if (target.closest("details")) return null; // 送信メッセージの開閉・選択は対象外
    const n = target.closest(".alert");
    return n ? Number(n.dataset.car) : null;
  }
  feedEl.addEventListener("pointerdown", function (ev) {
    const no = alertCarAt(ev.target);
    if (no !== null && !Number.isNaN(no)) select(no, true);
  });

  // ---- SOS 自動フォーカス --------------------------------------------------
  // 自動で選択が切り替わるが、選択は「いま表示している車両」を示すだけで、
  // 停止車両だけが選択対象になるわけではない(どの車両でも選択できる)。
  const handledSos = new Set();
  function handleSos(state) {
    const sosCars = state.cars.filter(function (c) { return c.status === "sos"; });
    el("topbar").classList.toggle("sos-active", sosCars.length > 0);
    const banner = el("sos-banner");
    banner.hidden = sosCars.length === 0;
    if (sosCars.length) {
      el("sos-banner-cars").textContent = sosCars.map(function (c) { return "#" + c.no; }).join(" ");
    }
    state.alerts.filter(function (a) { return a.level === "sos"; }).forEach(function (a) {
      const key = alertKey(a);
      if (handledSos.has(key)) return;
      handledSos.add(key);
      select(a.carNo, true);
    });
    if (!state.alerts.some(function (a) { return a.level === "sos"; })) handledSos.clear();
  }

  // ---- KPI -----------------------------------------------------------------
  function renderKpis(state) {
    el("kpi-running").textContent = state.summary.running;
    el("kpi-stopped").textContent = state.summary.stopped;
    el("kpi-sos").textContent = state.summary.sos;
    el("kpi-lost").textContent = state.summary.lost;
    document.querySelector(".kpi[data-k=sos]").classList.toggle("alert-on", state.summary.sos > 0);
    el("event-clock").textContent = state.clock + " JST";
  }

  // ---- デモ操作 --------------------------------------------------------------
  const clock = SimEngine.clock;
  el("btn-play").addEventListener("click", function () {
    clock.playing = !clock.playing;
    this.textContent = clock.playing ? "⏸ 一時停止" : "▶ 再生";
  });
  function setSpeed(x) {
    clock.speed = x;
    el("btn-x1").classList.toggle("active", x === 1);
    el("btn-x4").classList.toggle("active", x === 4);
  }
  el("btn-x1").addEventListener("click", function () { setSpeed(1); });
  el("btn-x4").addEventListener("click", function () { setSpeed(4); });
  setSpeed(1);
  el("btn-reset").addEventListener("click", function () { SimEngine.reset(); });
  el("scrub").addEventListener("input", function () { clock.t = Number(this.value); });

  // ---- メインループ ------------------------------------------------------------
  const startParam = new URLSearchParams(location.search).get("t");
  if (startParam !== null) clock.t = Math.max(0, Number(startParam) || 0);

  let lastTs = performance.now();
  let lastUi = -1000;
  let fitted = false;

  function frame(ts) {
    const dt = Math.min(0.2, (ts - lastTs) / 1000);
    lastTs = ts;
    SimEngine.advance(dt);
    const state = SimEngine.state();

    state.cars.forEach(function (c) { markers[c.no].setLatLng(c.latlng); });
    applyPinClasses();

    // 初回だけ「SSエリア + 全車の現在位置」に合わせる。
    // 使うのはアプリが持っている情報(エリアと受信済みの位置)だけで、コースは使わない。
    if (!fitted) {
      fitted = true;
      const b = areaLayer.getBounds();
      state.cars.forEach(function (c) { b.extend(c.latlng); });
      map.fitBounds(b.pad(0.08));
    }

    if (forceUi || ts - lastUi > 300) {
      forceUi = false;
      lastUi = ts;
      renderCarList(state);
      renderSelected(state);
      renderChart(state);
      renderFeed(state);
      renderKpis(state);
      handleSos(state);
      el("scrub").value = String(Math.floor(state.t));
      el("demo-time").textContent = Math.floor(state.t) + "s";
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})();
