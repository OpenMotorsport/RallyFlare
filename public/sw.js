// sw.js — PWA サービスワーカー(手書き・キャッシュファースト)
//
// VERSION を手動で上げる → 旧キャッシュを破棄、という流儀。
// **`/api/`(event/ingest/state/track/auth/admin/entries)は絶対にキャッシュしない**。
// これらはライブなポーリング/送信系(GET も含む)で、キャッシュすると古い管制状態を返してしまう。
//   → /api/ は respondWith せず素通し(ブラウザ既定=ネットワーク)。
//
// PRECACHE は「今存在するアプリシェル」だけを列挙する(存在しないファイルを install で取得すると
// 失敗するため)。各画面のページ本体・lib・Leaflet・js/(geo/detect)は cache-on-fetch で
// 初回参照時にキャッシュ(オフライン再訪に効く)。fetch ハンドラは /api/ 以外の同一オリジン GET を
// すべてキャッシュ対象にするため、PRECACHE 列挙分に限らず、このSWがキャッシュしうるファイル
// (ページ・lib・geo.js/detect.js・Leaflet 等の配信物。ruleset.json は画面が読まないので対象外)のいずれかを変更したら
// VERSION をバンプする。バンプを忘れると、訪問済みブラウザには古いキャッシュが無期限に残り続ける
// (例: detect.js の閾値修正が反映されず、同一イベントの管制端末間で判定ロジックがずれる)。
const VERSION = "rally-console-v28"; // v28: トップにライセンス表示と GitHub へのリンク(index.html)
// v27: v27: コメントの参照先を docs/design-constraints.md へ(動作の変更なし)
// v26: 使い方ページ(guide-organizer.html / guide-driver.html)を追加し、トップ・競技者ページ・エントリーリストからリンク
// v24: v24: なめらか表示の既定をオンに(console.html)
// v23: v23: コース登録はパスキーでログインした所有者か管理者だけ(course-setup / index / console.html)
// v22: v22: トップの「イベントを作成しました」カードをやめ、一覧の行を強調する(index.html)
// v21: v21: 管制に「なめらか表示」(ピンの位置だけ約16秒遅らせて連続して動かす)。console.html / lib/console-view.js / js/detect.js
// v20: v20: 各画面の js / css 参照に ?v=20 を付ける(HTTP キャッシュの古い lib と新しい HTML の組み合わせで競技者画面の OK が固まった)。driver.html の OK は送信を先に行う
// v19: v19: 管制コンソールにリプレイ(?replay=1)と速度超過一覧・CSV。console.html / lib/replay.js / js/detect.js
// v18: v18: 管制の地図に表示範囲ボタン(コース全体 / 各SSエリア / 全車)。console.html / lib/console-view.js
// v17: v17: 競技者画面の OK 送信を全画面で確認表示(送信中 → 送信済み)。driver.html / lib/driver-view.js
// v16: v16: cache-on-fetch でも ?v= を付けて取り直す(サーバー側キャッシュで古い lib/basemap.js が配られ続けたため)
// v15: v15: 全国表示(低ズーム)のとき地理院地図を選べなかったのを修正(lib/basemap.js)
// v14: v14: 背景地図の切り替え(lib/basemap.js。既定 OSM・予備 地理院地図)を console/course-setup に追加
// v13: v13: 主催者アカウント(パスキー)と参加トークン。index/driver/console-view を更新し、account/admin/entries.html・lib/webauthn-util.js・lib/entry-list.js・vendor/qrcode を追加
// (v12: 表示の設計制約に合わせた版へ。SSエリアのポリゴン・中立ピン・速度グラフ・絶対60km/h基準)
//
// ログイン状態で出し分けるページ(index/account/admin/entries)もキャッシュファーストでよい:
// ページ本体は静的なシェルで、ログイン状態・一覧はすべて表示のたびに /api/(キャッシュしない)から取る。

// 【重要】CacheStorage はオリジン全体で共有される。同じオリジンに別の PWA を同居させても壊れないよう、
// キャッシュ操作は必ず**自アプリの接頭辞スコープ**に限定する(activate で他アプリのキャッシュを消さない、
// fetch でオリジン横断の caches.match を使わない)。
const CACHE_PREFIX = "rally-console-"; // 旧フォルダ名のまま据え置く(改名前の配置で作られたキャッシュも activate で掃除できるように)

const PRECACHE = [
  "./",
  "./index.html",
  "./lib/webauthn-util.js", // index.html が読み込む(オフライン再訪でトップが壊れないように)
  "./manifest.webmanifest",
  "./css/base.css",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
];

self.addEventListener("install", (e) => {
  e.waitUntil(
    // 「VERSION 毎に一意な ?v=」+ cache:"reload" で HTTP キャッシュを決定的にバイパスして取得する
    // (HTTP キャッシュが古いシェルを返すと更新が届かないため)。保存はクエリ無しの素の URL。
    // 注: 本SWの fetch 照合は完全一致(ignoreSearch なし)のため、素URLで保存する本方式が前提。
    caches.open(VERSION).then((c) => Promise.all(PRECACHE.map((u) =>
      fetch(u + "?v=" + VERSION, { cache: "reload" }).then((res) => {
        if (!res.ok) throw new Error("precache " + u + ": " + res.status);
        return c.put(u, res);
      })
    )))
      // 部分キャッシュが残った状態で失敗させない(混入防止)
      .catch((err) => caches.delete(VERSION).then(() => { throw err; }))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k.startsWith(CACHE_PREFIX) && k !== VERSION).map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  // ライブ API は絶対にキャッシュ経由にしない(古い管制状態・送信結果を返さない)
  if (url.pathname.includes("/api/")) return;

  e.respondWith(
    // 自 VERSION のキャッシュのみ照合(オリジン横断の caches.match は使わない — 上記 CACHE_PREFIX 注記)
    caches.open(VERSION).then((c) => c.match(req)).then((hit) => {
      if (hit) return hit;
      // HTTP キャッシュと、レンタルサーバー側の静的ファイルキャッシュ(.js / .css に max-age=7日 が付き、
      // デプロイ直後もしばらく古い中身を返す)を避けるため、PRECACHE と同じく「VERSION 毎に一意な ?v=」+ cache:"reload" で取る。
      // これをしないと、VERSION を上げても新しいキャッシュに古い lib/*.js が入り直す。保存は元の URL(req)のまま。
      const bust = new URL(req.url);
      bust.searchParams.set("v", VERSION);
      return fetch(bust.href, { cache: "reload", credentials: "same-origin" }).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(VERSION).then((c) => c.put(req, copy));
        }
        return res;
      });
    })
  );
});
