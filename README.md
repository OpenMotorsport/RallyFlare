# RallyFlare

ラリー主催者向けのセーフティトラッキング。競技者のスマホが位置を送り、管制コンソールが
停止・SOS・速度超過・通信途絶を検知して知らせる。

- 配布形態は **Web / PWA のみ**(ネイティブアプリは作らない)
- **計算はクライアント、サーバーは保存と共有**。検知は管制コンソールのブラウザ内で走り、
  PHP は JSON の受け渡しと SQLite 保存だけを行う
- 素の PHP + SQLite + vanilla JS。フレームワーク・ビルド・常駐プロセスなし
  (さくらのレンタルサーバ スタンダードにアップロードするだけで動く)
- 専用サブドメインの直下で提供する(`https://rallyflare.<自分のドメイン>/`)。配信するのは `public/` の中身だけ
- フリー(無償)運営前提

`../LaplaceWeb`(LAP+ Web)からラリーに必要なファイルだけを抽出して独立させたもの(2026-11-20)。
以後は RallyFlare 単体として進め、親の構想(ドメイン中立コア・lapcore/WASM・ログ解析との共用)には
合わせない。文書やコメントに残る「Stage N」「REQ-xx」「将来 lapcore へ移植」は親の計画の名残。

## 設計上の制約

地図と表示は `docs/design-constraints.md` の6条件の範囲で作る(SS区間を識別可能に表示しない・ピンに状態を持たせない・
観客向け画面を作らない・地図にコースを描かない・SSエリア外の速度は絶対基準・速度の証跡は地図の外のグラフ)。
表示に手を入れる前に読む。

まだ確かめていないこと: 実 GPS での競技者ページ、複数端末での管制、実機でのコース登録の操作
(ブラウザでは replay を流して管制コンソールの主要操作と、コース登録のクリックでの頂点追加・保存までを確認済み)。

## リポジトリ構成

```
public/              配信ルート。この中身だけをサーバーへ置く
  index.html           トップ(主催者ログイン・イベント作成と一覧・既存イベントを開く)
  account.html         招待からのパスキー登録・初回の管理者登録・自分のパスキー管理
  admin.html           管理画面(主催者の招待・初期化つき再招待・停止 / 再開)
  entries.html         エントリーリスト(ゼッケン登録・参加URL・印刷用 QR シート)
  driver.html          競技者ページ(参加URL のトークンで参加)
  console.html         管制コンソール
  course-setup.html    コース登録
  sw.js / manifest.webmanifest / css/ / icons/   PWA 一式
  lib/                 画面の純ロジック(コース登録 / 管制表示 / 競技者表示 / ゼッケン入力 / パスキーの変換)
  js/                  計算部品: geo.js(track-model 検証・SSエリアの構築と内外判定)/ detect.js(検知)
  api/                 サーバー API: auth / admin / entries / event / ingest / state / track.php と lib/
  packs/rally/         検知ルールセット(ruleset.json。データのみ・検知の実行経路には入らない)
  vendor/              同梱ライブラリ(Leaflet / qrcode.js)
  data/                ランタイムデータ(config.php・accounts.sqlite3・1イベント = 1 SQLite。.htaccess で直アクセス拒否・git 追跡外)
harness/             全テストの入口(run-all.mjs)、共有ベクタとそのランナー、画面ロジックの回帰テスト
mockup/              ビルド不要のデモ。180秒シナリオと検知オラクル(*-after.* が現行の基準)
tools/replay.mjs     対策後モックの180秒シナリオを実 API へ送信する回帰ツール
tools/make-icons.py  アイコン一式(public/icons/ と public/favicon.ico)の生成(要 Pillow + Chrome)
docs/                design-constraints.md(表示の設計制約)/ rally-mvp.md(機能定義)/ auth.md(アカウント・パスキー・参加トークンの API 契約)/ screens.md(画面)/ ruleset.md(検知ルールセット)
```

開発対象は `public/`。
サーバーに置くのは `public/` の中身だけで、それ以外(文書・テスト・モック)はサーバーに置かない。

## テスト

前提: `node`(v18+)。依存パッケージなし。

```bash
node harness/run-all.mjs      # 全テスト(下の6本)。コミット前に回す

node harness/track-model.mjs  # track-model バリデータの JS / PHP 一致(共有ベクタ。php があれば PHP 側も検査)
node harness/detect.mjs       # ruleset.json を参照エンジンで評価し golden シナリオと照合
node harness/detect-engine.mjs # 実検知エンジン(public/js/detect.js)を180秒シナリオのオラクルと突き合わせる
node harness/ui-logic.mjs     # 画面の純ロジック(public/lib/)と180秒シナリオでの表示回帰
node harness/entry-list.mjs   # ゼッケンの入力書式(parseEntrySpec)・並び順・参加URL
node harness/auth-api.mjs     # アカウント・パスキー・エントリー・参加トークンの API(php が無ければスキップ)
```

`auth-api.mjs` は一時データディレクトリで `php -S localhost:<空きポート>` を起動し、Node 製のソフトウェア認証器
(`harness/lib/soft-authn.mjs`)で招待 → 登録 → ログイン → イベント作成 → エントリー → 送信を実 API に通す。

## ローカル動作確認

`public/` を docroot にする(要 `php` 8.0 以上、SQLite・openssl・mbstring 拡張)。
**パスキーは HTTPS か `localhost` でしか動かないので、`127.0.0.1` ではなく `localhost` で開く。**

1. `public/data/config.php` を置く(git 追跡外。書式は `docs/auth.md` 2章)。ローカルでは招待メールを送らずにファイルへ書く:
   ```php
   <?php
   return [
       'base_url'     => 'http://localhost:8330/',
       'admin_emails' => ['<管理者のメールアドレス>'],
       'mail_from'    => 'no-reply@localhost',
       'mail_mode'    => 'log',   // 招待メールは data/mail.log に1通1行の JSON で書かれる
   ];
   ```
2. サーバーを起動する
   ```bash
   php -S localhost:8330 -t public
   # http://localhost:8330/   (ログイン → イベント作成 → エントリー / 管制 / コース登録)
   ```
3. 初回は管理者が居ないので、トップの案内から `account.html` で管理者メールを入れる → `data/mail.log` の招待リンクを開いてパスキーを登録する
4. 管理画面(`admin.html`)で主催者を招待する(自分で試すなら別のメールアドレスで招待し、リンクを開く)

```bash
# 180秒シナリオを実 API へ送信。初回は管理画面で出した主催者の招待リンクを渡す(鍵は .env.replay-passkey.json に保存され、以後は不要)
node tools/replay.mjs --base http://localhost:8330 --invite "<招待リンク>"
node tools/replay.mjs --base http://localhost:8330
```

replay はログインしてイベントを作成し、全ゼッケンをエントリー登録して参加トークンを受け取り、SSエリア+POI の track を保存して15台分の走行・SOS・OK を送り、管制コンソールと競技者ページの URL を表示する。
検知しきい値は実時間で判定されるため、アラートを見るなら `--speed 1`(既定)、API の疎通確認だけなら `--speed 60`。

モックは配信ルートの外にあるので別に開く。

```bash
php -S localhost:8331 -t mockup
# http://localhost:8331/organizer-after.html    (管制コンソール)
# http://localhost:8331/course-setup-after.html (コース登録)
```

## デプロイ

専用のサブドメイン(例: `https://rallyflare.<自分のドメイン>/`)の直下で動かす前提。

1. サブドメインの公開フォルダを用意する(さくらのレンタルサーバなら、ドメイン設定でサブドメインを追加し、
   「Web公開フォルダ」に `~/www/` 配下の専用フォルダを指定する)
2. **`public/` の中身**をそのフォルダへアップロードする(`data/` と `data/.htaccess` も含める)
   ```
   rsync -av --include 'data/.htaccess' --exclude 'data/*' public/ <アカウント>@<アカウント>.sakura.ne.jp:~/www/<公開フォルダ>/
   ```
   手元の `data/`(ローカル用の `config.php`・SQLite・`mail.log`)を送らず、サーバー側のものを上書きしないため
   `data/*` を除外する(`--include` を先に書くと `.htaccess` だけは送られる。順序に注意)
3. サブドメインに無料 SSL を設定する。**HTTPS 必須**(競技者ページの位置情報 API とパスキーの要件)
4. サーバー上に `data/config.php` を作る(git 追跡外。`docs/auth.md` 2章):
   ```php
   <?php
   return [
       'base_url'     => 'https://rallyflare.<自分のドメイン>/',   // 末尾スラッシュ付き。パスキーの rpId と Origin 検査はここから決まる
       'admin_emails' => ['<管理者のメールアドレス>'],
       'mail_from'    => 'no-reply@rallyflare.<自分のドメイン>',
       'mail_mode'    => 'mail',                                   // mb_send_mail で送る
   ];
   ```
   `base_url` は実際に開く URL と完全に一致させる(違うと POST が 403 `bad origin`、パスキーも使えない)。
   サブドメインを後から変えると全員のパスキーが使えなくなる(再招待が必要)
5. `https://rallyflare.<自分のドメイン>/data/` と `/data/config.php` の中身が見えないこと(403、または空)を確認する
   (`data/.htaccess` が直アクセスを遮断している。`config.php` は PHP なので実行されても何も出力しない)
6. **初回の管理者登録**: トップページの案内から `account.html` を開き、`admin_emails` のアドレスを入れて送信 →
   届いた招待メールのリンクからパスキーを登録する(招待は24時間・1回限り)。メールが届かないときは一時的に
   `mail_mode` を `'log'` にして `data/mail.log` のリンクを使い、終わったら `'mail'` に戻して `mail.log` を消す
7. 管理画面から主催者を招待し、主催者がログインしてイベントを作成・エントリー登録できることを確認する

- PHP は 8.0 以上(SQLite / PDO・openssl・mbstring 拡張)。データベースの設定は不要(`data/` に自動で作られる)
- 画面はすべて相対パスで参照し合うので、サブドメイン直下でなくサブフォルダに置いても動く
- 位置データは平文で SQLite に保存される。イベント終了後はトップの一覧からイベントを削除する(`data/ev_<コード>.sqlite3` が消える)
- 配信物を更新したら `sw.js` の `VERSION` を上げる(上げないと訪問済み端末に古いコードが残る)

運用上の制約(画面点灯+給電が前提、ポーリング1秒・SSエリア内は逐次送信、主催者はパスキーだけ、参加URLの扱い)は
`docs/rally-mvp.md` 8章、アカウントの運用(端末の紛失・管理者のパスキー喪失・招待メールが届かないとき)は `docs/auth.md` 7章。

## 本番サーバーでの負荷計測(2026-12-11)

管制の1秒ポーリングと、SSエリア内の逐次送信を入れたときに、本番と同じサーバー(XServer、nginx + PHP-FPM 8.3)で測った結果。
本番のイベントやアカウントには触れていない。同じサーバー上の一時フォルダに `public/` の複製と専用の `data/` を置き、テスト用イベントで測ってから、フォルダごと削除した。

**送信と取得**: 各車は1秒ごとに1点を `api/ingest.php` へ送り、各管制は1秒ごとに `api/state.php` を増分取得した。

| 条件 | 時間 | 送信(`ingest.php`) | 取得(`state.php`) | エラー |
|---|---|---|---|---|
| 10台・管制3台 | 3分 | 1,783回。中央値 24ms、95% 35ms、99% 45ms、最大 272ms | 535回。中央値 22ms、95% 34ms | 0件(全件 200) |
| 15台・管制6台 | 1分 | 892回。中央値 22ms、95% 32ms、最大 128ms | 357回。中央値 20ms、95% 35ms | 0件(全件 200) |

時間は手元からの往復で、大半は通信の時間。1回の処理は1秒の間隔より十分に短く、管制を倍に増やしても応答時間は変わらなかった。

**同じ日に測った参考値**:
- SQLite を開いて読んで閉じる処理は、中央値 0.04ms、最大 0.2ms。毎回開き直すポーリングでも負担にならない。
- SSE(サーバーから流し続ける方式)は、1通が約4KB 未満だと前段の nginx に溜められ、まとめて届いた。4KB 以上なら毎秒届き、300秒つないでも切られなかった。管制はポーリングを採用し、SSE は使っていない。

**2時間の連続試験(同日 14:41〜16:41)**: 10台が1秒ごとに送信し、管制3台が1秒ごとに取得した。上と同じ一時フォルダ方式で、試験後に削除した。
送信元は、Wi-Fi を切ったスマホ1台のブラウザ(LTE 回線)。同じ一時フォルダに置いた試験用ページが、10台分と管制3台分の通信を出し、1分ごとの集計をサーバーへ記録した。
並行して、PC で試験用イベントの管制画面を2時間開いたままにした。

| 項目 | 結果 |
|---|---|
| 送信 | 71,924 / 72,000回(想定どおり)。エラー0件 |
| 取得 | 21,577 / 21,600回。エラー0件 |
| 応答時間(LTE から) | 1〜20分は中央値 約110〜130ms、95% 210〜340ms。30分以降は中央値 約150〜235ms、95% 310〜750ms |
| データファイル | 2時間で 4.4MB(`ev_<コード>.sqlite3`) |
| 管制画面(PC の Chrome) | 2時間後のタブのメモリ 約100MB。動作が遅くなった印象は無い |

- 30分以降に応答時間が延びたのは、LTE 側の事情と考えられる。試験直後に PC(自宅回線)から測ると、取得は中央値 74ms で、試験前の約62ms とほぼ同じだった。
- 最大2秒台の遅れは、30分ごとの「管制を開き直したときの初回読み込み」と同じ時刻にだけ出た。
- **管制を開き直したときの初回読み込み(`state.php?init=1`)は約1.1MB ある**(直近15分の全車の位置。上限8000点)。PC の回線では約0.2秒だが、LTE では1.6〜4.7秒かかった。管制をモバイル回線で開く場合は、開き直すたびに数秒待つ。

**測っていないこと**:
- 2時間を超える運用(競技1日分)。
- 共用サーバの他の利用者が重い時間帯の影響。
- 複数のスマホ・複数の回線から同時に届く場合(試験はスマホ1台から全車分を出した)。

本番で初めて使うときは、管制の「更新 N秒前」と、競技者画面の「未送信 N点」が増え続けないかを見る。

## 文書

- `docs/design-constraints.md` — 表示の設計制約(地図と表示を変える前に読む)
- `docs/rally-mvp.md` — 機能定義(検知ルール 5.3 / コース登録 5.4 / 送信プロトコル 7.1 / track-model 7.2)
- `docs/auth.md` — アカウント・パスキー・参加トークン(API 契約・設定ファイル・運用メモ)
- `docs/screens.md` — 画面(`public/`)の仕様・実装上の注意・検証状況
- `docs/ruleset.md` — 検知ルールセットの内容、使われ方、機能定義 5.3 との対応表

## ライセンス・帰属

- 本体は BSD-3-Clause(`LICENSE`)。同梱ライブラリと地図・コースのデータは、それぞれのライセンスと帰属表示に従う。
- コースデータ(`mockup/js/course-data.js`)は OpenStreetMap の実道路座標から機械生成したもの(© OpenStreetMap contributors、ODbL 1.0。https://www.openstreetmap.org/copyright)。
- QR コードの生成は qrcode.js(`public/vendor/qrcode/`、© Kazuhiko Arase、MIT)。
- 地図描画は Leaflet(`public/vendor/leaflet/`・`mockup/vendor/leaflet/`、BSD-2-Clause)。背景地図は OpenStreetMap タイル(© OpenStreetMap contributors)が既定で、予備に地理院タイル(国土地理院。出典リンク付き)。定義は `public/lib/basemap.js`。どちらも無保証で、タイルの先読み・一括取得・オフライン保存は規約上できない。
