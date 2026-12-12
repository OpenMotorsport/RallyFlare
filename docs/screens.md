# 画面(public/)— 仕様と実装メモ

```
public/*.html           7画面の PWA + sw.js
public/lib/             DOM・Leaflet・Geolocation を持たない純ロジック(テスト対象)
harness/ui-logic.mjs    ヘッドレス回帰テスト
```

## 画面

| 画面 | 役割 |
|---|---|
| `index.html` | トップ。未ログイン: 主催者ログイン(パスキー)と「既存のイベントを開く(コード+主催者キー)」。ログイン中: イベント作成・自分のイベント一覧(admin は全件)・ログアウト |
| `account.html` | 招待リンク(`?invite=`)からのパスキー登録、初回の管理者登録(bootstrap)、自分のパスキーの一覧・端末追加・削除 |
| `admin.html` | 管理者用。利用者一覧・主催者の招待・パスキーの初期化つき再招待・停止 / 再開 |
| `entries.html` | エントリーリスト(`?event=CODE`)。ゼッケン登録・参加URL・最終受信・削除・再発行・印刷用シート(ゼッケン+QR) |
| `driver.html` | 競技者ページ。参加URL(`?event=&car=&token=`)で参加・位置送信・走行中表示・速度注意・SOS / OK |
| `console.html` | 管制コンソール。SSエリアの地図・サマリ・車両リスト・選択車両パネル・速度グラフ・アラートフィード |
| `course-setup.html` | コース登録。SSエリアを地図上で囲む+地点(POI)を置く → track-model 生成 → 保存 |
| `guide-organizer.html` | 主催者向けの使い方(静的。インライン SVG の図つき)。トップからリンク |
| `guide-driver.html` | 参加者(競技者)向けの使い方(静的。スマホ縦で読む前提)。トップ・競技者ページの参加画面・エントリーリストからリンク |

- 使い方ページの図にも `design-constraints.md` の条件を当てはめる(SS を識別表示しない・ルートや軌跡を描かない・ピンに状態を持たせない・観客向けにしない)。画面の文言・しきい値・手順を変えたら、この2ページも直す

- 位置送信は `rally-mvp.md` 7.1 のメッセージ形式(batch / sos / ok / stop。全メッセージに参加トークン `token`)
- アカウント・パスキー・エントリーの API 契約は `docs/auth.md`。画面はログイン状態を毎回 `api/auth.php?a=me` から取る
  (ページ本体は静的なので `sw.js` のキャッシュファーストでも出し分けが壊れない)
- 画面間・アセットの参照はすべて相対パス(`api/` `js/` `lib/` `vendor/` `packs/`)。
  サブドメイン直下でもサブフォルダでも動く

### 管制コンソール(`console.html`)

- 最初の表示範囲: コース登録済みなら全 SS エリア+地点が収まる範囲。未登録なら、最初に位置を受信した時点で全車が収まる範囲(それまでは日本全体)。
  地図左下の表示範囲ボタン(`viewTargets`:コース全体 / 各 SS エリア / 全車)で、1クリックでその範囲に合わせられる。
  ボタンは表示範囲を動かすだけで、押したエリアを地図上で強調しない(塗り・線・ラベルは全エリア同じまま。`design-constraints.md` 条件1)
- **地図**: SSエリアは全て同じ見た目の粗いポリゴン(破線の輪郭+薄い塗り)に「<名前> エリア」のラベル。
  POI は `label` を入れたバッジ(`name` はツールチップ)。コース線は描かない。表示範囲はエリアと POI に合わせる。
  `buildCourse` が null(SSエリアの無い・旧形式の track)なら「コース未登録」の案内を出す
- **車両ピン**: 全車同じ中立のピン。選択中だけリングが付き前面に出る。ピンをクリックするとその車を選択。
  状態クラス・速度超過の強調・ポップアップは無い
- **右パネル**(上から): 共有ボックス / 車両リスト(「位置」列は `zone`、選択行は枠線)/
  選択車両パネル(状態・速度・位置・最終受信・停止時間・選択解除)/ 速度グラフ / アラートフィード
- **速度グラフ**: SVG。60km/h の基準線と、それを超える部分の塗り。SSエリア内の時間帯は灰色の帯(監視対象外)で
  速度を描かない。グラフを押す(`pointerdown`)と、その時刻の位置を地図に中立の◆で**1点だけ**出し、前の点は消す。
  SSエリア内の時刻・記録の無い時刻では出さない。車を切り替える・選択解除すると点も固定窓も消える
- **窓**: 既定は直近120秒で現在時刻に追従。速度超過アラートを押すと、その車を選択し、アラートの from–to に固定
  (120秒より長ければ 1.25 倍に広げる)。「現在に戻す」で追従に戻る。それ以外のアラートを押すと選択して追従に戻る
- **SOS**: 新しい SOS アラートで、その車を選択して地図をパン(ポップアップは出さない)。まだ SOS 中の車に限る
  (OK で応答済みの SOS はページ再読込時にフォーカスを奪わない)
- **コース未登録**: グラフに速度を出さず、`pickAt` は `"nocourse"`。SS内外を判定できないので、SS内の速度を見せないため

### なめらか表示(管制・リプレイ共通の任意モード)

地図左下のチェック「なめらか表示(ピンの位置は数秒〜十数秒前)」。位置は端末から届く(SSエリア内は約1.5秒毎に逐次、SSエリア外は10秒毎にまとめて)。
管制は1秒毎に取りに行くが、最新の点に置くだけだとピンが飛び飛びに動く。
オンにすると、走行中の車のピンを「遅延 d 前にいた位置」に置き、届いている記録の間を直線でつないで 0.1 秒毎に動かす(`RallyConsoleView.smoothPosition`)。

- 遅延 d は**車ごと**に自動で決める。目標値(`smoothDelayTarget`)= 受信時刻が直近20秒の各記録について
  「1つ前の記録との間隔(30秒超は数えない)+到着の遅れ(受信時刻 − 端末時刻 − 時計のずれ)」の最大値 + 取得間隔1秒(リプレイは0)+ 余裕1秒 を、3〜16秒に収めた値。
  逐次送信の車は約3.5秒、10秒バッチの車(SSエリア外・古いキャッシュの競技者ページ・回線が悪くまとめて届く車)は約13秒になる。直近の記録が無ければ今の値を保つ
- 目標値が変わっても急に変えない(`nextSmoothDelay`): 表示時刻1秒あたり±0.5秒まで。表示時刻(現在 − d)は逆戻りしないので、ピンが飛んだり逆走したりしない。
  前回から5秒超空いた(シーク・久しぶりの表示)ときは目標値へ直接合わせる。状態(車ごとの今の d)は `console.html` が持つ(`__rallyConsole.smoothDelayOf(no)`)

- 遅らせるのは**走行中の車のピンの位置だけ**。一覧・状態・件数・アラート・速度グラフ・SOS バナーは遅らせない
- 停止・停止OK・SOS・未受信の車のピンは、最新の位置にすぐ置く
- 端末時計のずれは「受信時刻 − 端末時刻」の最小値で打ち消す。記録が30秒以上空いた区間は直線でつながない
- 出すのは各車1点だけで、通った跡は残さない(`design-constraints.md` 条件4・6)。設定は端末ごとに `localStorage` に保存。既定はオン(オフにした端末だけオフのまま)

### リプレイと速度超過一覧(`console.html?event=&key=&replay=1`)

ライブの管制とは別タブで開く(右パネル上部の「リプレイ・速度超過一覧」)。ライブ側の取り込み・描画の経路は変えていない。

- 開くと `state.php` の増分読み(`sinceP` / `sinceE`)を先頭から繰り返して全期間を取り込み、受信時刻順のタイムラインにする。
  サーバー側の変更は無い(認証は主催者キー)。開催中は5秒毎の取り込みでタイムラインが伸びる(ライブの管制は1秒毎)
- 時間軸は**サーバーの受信時刻**。再生位置 T では「受信時刻 ≦ T の行だけを流した検知エンジン」を `evaluate(T)` する
  = ライブの管制がその時刻に見ていた内容。先へは差分だけ流し、戻るときは作り直して先頭から流す(`RallyReplay.createPlayer`)
- 再生バー: 再生 / 一時停止、倍速(×1〜×120)、±1分、スライダー、再生位置の日時。最初は最後の時点で止まっている
- 表示は一覧・選択パネル・速度グラフ・アラート・地図ともライブと共通。地図に出すのは**その時刻の各車の位置だけ**で、
  通った跡を線や点列で残さない。巻き戻した時刻にまだ位置の無い車のピンは消す(`design-constraints.md` 条件4・6)
- **速度超過一覧**: 全期間を別の検知エンジンに流して、SSエリア外の速度超過を全件拾う(`scanSpeeding`。フィードの300件上限に依らない)。
  右パネルに重ねて表で出し、行を押すとその時刻へ移動・その車を選択・速度グラフをその時間帯に固定する。
  「CSV で保存」は BOM 付き UTF-8(ゼッケン・開始 / 終了時刻・継続秒・最高速度・基準・検知地点の緯度経度)
- リプレイ中もライブの SOS を見落とさないよう、全データを流した検知エンジンを現在時刻で評価し、
  SOS 中の車がいれば再生バーに「ライブで SOS 発生中」を出す
- 帯の色と「リプレイ表示中(ライブではありません)」の表示で、ライブと見分ける。検証用フックは `__rallyConsole.replay`

### トップ(`index.html`)

- `?a=me` の結果で 未設定(`configured:false`)/ bootstrap(管理者未登録 → `account.html` へ案内)/ 未ログイン / ログイン中 を出し分ける
- ログイン中: イベント作成(作成したイベントは下の一覧で「作成しました」と強調される。専用の結果カードは無い)、`event.php?mine=1` の一覧
  (各行に 管制コンソール・コース登録・エントリー・削除)。削除は画面内の確認欄でイベントコードを入力したときだけ実行できる
- 未ログイン・未設定: 「既存のイベントを開く」(コード+主催者キー → `console.html?event=&key=`)。競技者の分岐は無い
  (参加は配られた参加URLから)
- 一覧の描画は `textContent` と `createElement` だけ(イベント名・メールを HTML として解釈しない)

### アカウント(`account.html`)

- `?invite=<token>`: `invite-info` で宛先と役割を出し、端末名(任意)を付けてパスキーを登録する。成功したら URL から invite を外す
- bootstrap かつ未ログイン: 管理者メールを入力 → `bootstrap`。応答は常に「該当アドレスなら送った」(当否を漏らさない)
- ログイン中: 自分のパスキー一覧・端末の追加(`register-options` をトークンなしで)・削除(画面内確認。最後の1個は消せない)
- パスキーの変換(base64url ⇔ ArrayBuffer、credential → JSON)は `lib/webauthn-util.js`(`RallyWebAuthn`)。
  `getPublicKey` などが無い古いブラウザでは更新を促す

### 管理(`admin.html`)

- admin 以外には「管理者のみ」と表示。利用者一覧(役割・停止中・招待中・パスキー数・イベント数)
- 招待: メール入力 → 送信結果と招待リンクを表示(メールが届かないときは手渡しする)
- 「パスキーを初期化して再招待」(`reset:true`。画面内確認)と停止 / 再開は、自分の行には出さない(サーバーも拒否する)

### エントリーリスト(`entries.html`)

- 未ログインは「ログインが必要です」とトップへのリンク(自動では移動しない)。所有者か admin 以外は 403 の文言
- 入力欄(`1-60, 0, 00, S1` など。書式は `docs/auth.md` 5.1、`lib/entry-list.js` の `parseEntrySpec`)から、
  台数・新規 / 登録済みの内訳・チップ・エラーをその場で出し、新規分だけ登録する
- 一覧は `compareCarNo` 順(`0` < `00` < `1` < `2` < `10`)。参加URL とコピー、最終受信、再発行・削除(行内で確認)。
  行ノードは使い回し、クリックは tbody に委譲する(クリップボードへの書き込みのため `pointerdown` ではなく `click`)。30秒毎に読み直す
- 印刷用シート: 1台1枠(ゼッケン大・イベント名・QR・URL)。`break-inside: avoid`、`@media print` で操作 UI を隠す。
  QR は `vendor/qrcode/qrcode.js` の SVG(`innerHTML` に入れるのはこれだけ)

### 競技者ページ(`driver.html`)

- 参加情報は URL の `event` / `car` / `token` だけから取る(手入力欄は無い)。どれかが欠けていれば参加ボタンを無効にして案内を出す
- 参加前に `event.php?event=&car=&token=` を呼び、`entryOk !== true` なら「参加URLが無効です。主催者に確認してください」
- batch / sos / ok / stop の全メッセージと再送に `token` を付ける。ingest が 403 を返したら送信を止め、同じ文言を常時表示する。
  未送信の位置(`queue`)と未送達の sos / ok / stop(`pendingEvents`)は消さない。圏外(fetch の失敗)は従来どおり「オフライン」
- 位置の送信: 位置は1.5秒以上の間隔で `queue` に積む。SSエリア外とコース未登録は10秒毎のバッチ送信。
  **SSエリア内は位置が更新されるたびに、たまっている分をすぐ送る**(SSに入った瞬間も同じ。判定は `sendNow`)。
  送信中は次を出さず、その間の点は次回まとめて送る。送信開始の間隔は最短1秒。直前の送信が失敗(圏外・サーバーエラー)したら
  逐次送信をやめ、10秒毎の再送で成功してから再開する。SSを出た後は10秒タイマーに任せる

- 位置チップ(`zoneChip`): コース未登録=「コース未登録(位置は送信されています)」/ SSエリア内=「<名前> · SSエリア内」/
  SSエリア外=「SSエリア外 · 60 km/h 以上は管制に記録」
- 速度警告(`speedWarning`): コース登録済みでSSエリア外のとき、60km/h 以上で level 2「速度超過 — 管制に記録されます」、
  55km/h 以上で level 1「速度注意(基準 60 km/h)」。SSエリア内とコース未登録では出さない。停止警告は従来どおり
- OK 送信の確認(`okNotice`): OK を押すと全画面で「OK 送信中」(灰)を出し、サーバーが受け取った時点で「OK 送信済み」(緑・到達時刻・振動)に変える。
  届く前に「送信しました」と言わない。送信済みは4秒で自動的に閉じ、送信中(圏外で再送中)と送信不可(参加URLが無効・赤)は「閉じる」を押すまで残す。
  閉じた後も走行画面のボタン下に結果を1行残す(「… OK 送信中 — まだ届いていません」→「✓ OK 送信済み(時刻 到達)」)。SOS 画面の「OKに変更」も同じ表示
- 判定は `course.areaAt(lat, lon)`。コース記録モードは無い(廃止)。地図は無い

### コース登録(`course-setup.html`)

- 地図クリックで、選択中のSSエリアに頂点を追加。頂点はドラッグで移動・クリックで削除。編集できるのは選択中のエリアだけ
- SSエリアは追加・削除・選択切替・名前入力。地図クリックで置くものを「SSエリアの頂点 / S / F / SP / その他の地点」から選ぶ
  (地点を1つ置くと頂点モードに戻る)。地点は一覧でラベル(3文字以内)と名前を編集・削除、地図上でドラッグ移動
- 表示: 地点は線で結ばない。SSエリアは全て同じ色で、選択中は実線・他は破線(区別のための色分けではない)
- 説明文: 「粗いままで構わない」ことと、粗いエリアの代償(SS手前の一般道もSS内扱い)を書く。頂点が40点を超えると注意、
  199点を超えると保存不可。速度基準は入力欄を持たず「SSエリア外で 60km/h 以上が10秒継続」を固定の説明として表示
- 起動時に `GET api/track.php?event=` で既存登録を読む。旧形式(LineString など)は読み込まず通知して空の SS1 から始める
- **開けるのはパスキーでログインした、そのイベントの所有者か管理者だけ**(主催者キーでは開けない・保存できない)。起動時に `GET api/track.php?event=&edit=1` で確かめ、だめなら理由とトップへのリンクだけを出す
- 保存は `POST api/track.php {event,track}`(セッションクッキー)。先に画面側の検証と `RallyCourseBuilder.validate` を通す。未保存で離れるときは確認

## やらないこと

- **検知はしない**。管制コンソールは `{cars, alerts, summary}` を受け取って表示するだけ
  - 実画面: `console.html` が `api/state.php` を1秒毎にポーリング → `js/detect.js`(`LapDetect`)の
    `ingestPoint` / `ingestEvent` → `evaluate(now)` → `lib/console-view.js` で表示用に投影。グラフ用の履歴は `history(carNo)`
  - テスト: 供給元を `mockup/js/sim-engine-after.js`(デモの検知オラクル)に差し替える
- 保存・API の実体は持たない(`api/` を HTTP で呼ぶ)
- ゾーン種別・しきい値は画面側で定義しない(検知は `js/detect.js`。データ表現は `packs/rally/ruleset.json` → `ruleset.md`)
- **観客向け画面は作らない**(`design-constraints.md` 条件3。恒久的に対象外)

## public/lib/

| ファイル | 役割 |
|---|---|
| `course-builder.js` | コース登録の純ロジック。`buildTrackModel({event, areas, pois})`(座標5桁・id 採番)/ `fromTrackModel`(旧形式は null)/ 面の検査(`areaProblem`:自己交差・面積0.01km²未満・頂点数)/ `validate` → `{ok, errors}`(`LapGeo.validateTrackModel` に id 重複と面の検査を足す)。ブラウザでは `geo.js` が定義する `LapGeo`、node では `require` で取る |
| `console-view.js` | 管制コンソールの表示投影。`{cars, alerts, summary}` → バッジ・並び順・KPI・車両行(`carRows`)・アラートフィード(`feedEntries`)・選択パネル(`selectedPanel`)・速度グラフのモデル(`chartWindow` / `chartModel` / `timeAtX` / `pickRecord`)・なめらか表示(`smoothPosition` / `smoothDelayTarget` / `nextSmoothDelay`) |
| `driver-view.js` | 競技者ページの位置チップ(`zoneChip`)・速度警告(`speedWarning`)・OK 送信の表示(`okNotice`)・SSエリア内の逐次送信の判定(`sendNow`) |
| `replay.js` | リプレイと速度超過一覧の純ロジック。`buildTimeline` / `appendRows` / `range` / `createPlayer`(`seek(T)`)/ `scanSpeeding` / `speedingCsv` / `advance`。検知は再実装せず `LapDetect` に流し直すだけ(テストは `harness/detect-engine.mjs`) |
| `basemap.js` | 背景地図(管制コンソール・コース登録で共用)。`LAYERS`(既定 OpenStreetMap・予備 地理院地図)と `mount(L, map, {storage, notify})`。地図右上のコントロールで切り替え、選択は端末に保存(`localStorage` の `rf_basemap`)。1枚も読めないまま6回失敗したら予備へ1回だけ自動で切り替える(保存しない)。Leaflet は引数で受け取る |

`console-view.js` は `mockup/js/organizer-after.js` を手本にしてある。
テスト用の保存スタブは `harness/lib/lapserv-stub.js`(配信物には含めない)。

## 制約

- Web / PWA のみ。スマホ(競技者)+ PC(管制)
- バックグラウンドで GPS を取れない → Wake Lock + 給電を運用で担保(`rally-mvp.md` 8章)
- 地図・表示の作りは `design-constraints.md` の制約を受ける。
  本番画面はこれに沿っている(コース線なし・ピンは中立・速度は地図の外・観客画面なし)。新しい表示を足すときは同文書「表示を足すときの確認」で確かめる

## 実装上の注意

- **`course-setup.html` のスクリプトロード順**: 静的 `<script src>` で leaflet → `js/geo.js` → `lib/course-builder.js`。
  `geo.js` の `LapGeo` は classic script のトップレベル `const` なので、後続の script から素の名前で見える
- **`sw.js` は `/api/` をキャッシュしない**。ポーリング/送信系をキャッシュすると古い管制状態を返してしまう。
  それ以外の同一オリジン GET は初回参照時にキャッシュするので、配信物(ページ・lib・`geo.js`・`detect.js`・
  `ruleset.json`)を変えたら **`VERSION` を上げる**。忘れると訪問済みブラウザに古いコードが残り、
  管制端末間で判定がずれる。`PRECACHE` には実在するファイルだけを書く(無いと install が失敗する)。
- **アラートの時刻**: `detect.js` のアラートは `.t`(ms)だけを持ち、`.clock` は無い。`console.html` が `clockStr(t)` で補う。
  速度超過アラートだけ `kind:"speeding"` と `from` / `to`(ms)を持つ
- **一覧とアラート帯の再描画**: 行・帯の DOM ノードは使い回し、変わったセルだけ更新し、位置が変わったノードだけ
  `insertBefore` で動かす。クリックは親へ委譲して `pointerdown` で確定する。`innerHTML` の総入れ替えに戻すと
  クリックの取りこぼしが再発する。
- **グラフは端末時計(`fix.t`)**: 追従窓はサーバー推定時刻で動くため、時計が大きくずれた端末の点は窓から外れうる
- **検証用フック**: 各画面は `window.__rallyIndex` / `__rallyAccount` / `__rallyAdmin` / `__rallyEntries` / `__rallyDriver` /
  `__rallyConsole` / `__rallyCourse` を公開する。
  - `__rallyIndex`: `createEvent(name)` / `refresh()` / `me()` / `login()` / `logout()` / `loadEvents()` / `deleteEvent(code)`
  - `__rallyAccount`: `refresh()` / `me()` / `inviteInfo(token)` / `register(label, token?)` / `bootstrap(email)` / `loadCredentials()` / `deleteCredential(id)`
  - `__rallyAdmin`: `refresh()` / `me()` / `load()` / `invite(email, reset)` / `setDisabled(id, disabled)`
  - `__rallyEntries`: `load()` / `setSpec(text)` / `add(cars)` / `remove(cars)` / `reissue(car)` / `urlOf(car)` / `renderSheet()`、`entries` / `parsed` / `st`
  - `__rallyDriver`: `ingestFix()` で実 GPS の代わりに位置を流し込める。`area`(SSエリアなら `{id,name,...}`、外・未登録なら null)、
    `blocked`(ingest が 403 で送信停止中か)を公開
  - `__rallyConsole`: `selected` / `picked` / `pin` / `chart` / `histMarker`(getter)、`select(no)` / `deselect()` / `follow()`、
    `pickAt(tMs)` → `"ok" | "ss" | "none" | "nosel" | "nocourse"`
  - `__rallyCourse`: `areas` / `pois` / `current` / `placing`、`selectArea` / `addArea` / `removeArea` / `addVertex` / `moveVertex` /
    `removeVertex` / `addPoi` / `movePoi` / `removePoi`、`buildTrackModel` / `validate` / `localValidate` / `loadTrack` / `save`

## 受け入れ条件と検証状況

| | 条件 | 状況 |
|---|---|---|
| AC-1 | 競技者ページで参加 → 送信 → 速度注意表示の一連が動く | `driver-view.js` の判定は node で確認。実 GPS(`watchPosition`)・実機での通し確認は未実施 |
| AC-2 | 管制コンソールが車両状態を重大度順に表示し、行クリックで車両を選択して地図がパンする。速度超過アラートからグラフで証跡を見られる | 実 API(`tools/replay.mjs`)の流し込みでブラウザ確認済み(車・アラート・グラフの選択、グラフを押した位置の1点表示、選択解除)。実機・複数端末は未実施 |
| AC-3 | コース登録でSSエリアを囲む → track-model 生成 → バリデータ通過 → 保存が成功する | 生成・検証・往復(`fromTrackModel`→`buildTrackModel`)は node で確認、PHP 側検証も通過。ブラウザでも地図クリックでの頂点追加・自己交差の検出・保存ボタンでの保存と再読み込みを確認(2026-11-20。頂点とPOIのドラッグは未確認) |
| AC-4 | 招待 → パスキー登録 → ログイン → イベント作成 → エントリー登録 → 参加URLで送信、が通る | API は `harness/auth-api.mjs`(Node 製ソフトウェア認証器 ES256)と `tools/replay.mjs` で確認。各ページが 200 で返り参照ファイルが実在することは curl で確認。**ブラウザでの実際のパスキー操作(`navigator.credentials.create/get`)・RSA 鍵・実メール送信・印刷プレビュー・画面の見た目は未確認** |

- `public/lib/` は `node harness/ui-logic.mjs` で検証する(`course-builder` の生成と検証、共有ベクタ、
  180秒デモシナリオ(`mockup/js/sim-engine-after.js`)での管制表示の回帰)。保存先はスタブ
- `public/lib/entry-list.js` は `node harness/entry-list.mjs`、アカウント・エントリー・参加トークンの API は `node harness/auth-api.mjs`
- **未検証**: 頂点・POI のドラッグ、実 GPS での起動、実機、パスキーの実ブラウザ操作、新しい3画面と entries.html の表示。E2E テストは無い
