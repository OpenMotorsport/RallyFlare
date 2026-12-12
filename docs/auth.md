# アカウント・パスキー・参加トークン(仕様)

イベント作成の権限と、競技者のゼッケン偽装防止の仕様。実装は `public/api/`、画面は `public/*.html`。
この文書が API の契約で、サーバー(PHP)・画面(JS)・テスト(`harness/auth-api.mjs`)はこれに合わせる。

## 1. 全体像

| 誰が | 何で認証するか | できること |
|---|---|---|
| 管理者(admin) | メール+パスキー | 主催者の招待・停止、全イベントの閲覧と削除、主催者と同じこと |
| 主催者(organizer) | メール+パスキー(管理者の招待が必要) | イベント作成、自分のイベントの一覧・削除、エントリーリストと参加トークンの発行、**コース登録**(`track.php` POST) |
| 管制スタッフ | イベントコード+主催者キー(URL 共有。従来どおり) | 管制コンソール(`state.php`)だけ。コース登録はできない(2026-12-09 から) |
| 競技者 | イベントコード+ゼッケン+参加トークン(個別 URL / QR) | 位置・SOS・OK の送信(`ingest.php`) |

- パスワードはどこにも保存しない。メールアドレスは「誰のアカウントか」の識別と招待の宛先。
- 招待リンク = 主催者(または管理者)アカウントにパスキーを登録するための1回限りのリンク。競技者の参加 URL とは別物。
- サーバーは保存と照合だけ。常駐プロセス・外部ライブラリなし(PHP 8.0 以上、`openssl`・`pdo_sqlite`・`mbstring`)。

## 2. 設定ファイル `data/config.php`

`public/data/config.php`(git 追跡外。`data/` は `.htaccess` で直アクセス拒否、かつ PHP なので配信されても中身は出ない)。

```php
<?php
return [
    'base_url'     => 'https://rallyflare.example.org/', // 末尾スラッシュ付き。origin と rpId はここから導く
    'admin_emails' => ['admin@example.org'],             // 管理者にできるメールアドレス
    'mail_from'    => 'no-reply@rallyflare.example.org',
    'mail_mode'    => 'mail',                            // 'mail' = mb_send_mail で送る / 'log' = data/mail.log に書くだけ(開発・テスト)
];
```

- ファイルが無い・`base_url` か `admin_emails` が無いとき: `auth.php` / `admin.php` / `entries.php` と `event.php` の POST は `503 {"ok":false,"error":"not configured"}`。既存の `ingest` / `state` と `track` の公開 GET は影響を受けない(`track` の保存は 503)(ただし `ingest` は 5 章のトークン照合が必須)。
- origin = `base_url` の `scheme://host[:port]`。rpId = host。ローカル開発は `http://localhost:8330/`(パスキーは HTTPS か `localhost` でしか動かない。`127.0.0.1` は不可)。
- データディレクトリは環境変数 `RALLYFLARE_DATA_DIR` があればそれを使う(テスト用)。無ければ従来どおり `public/data/`。`config.php`・`accounts.sqlite3`・`mail.log`・`ev_*.sqlite3` はすべてこのディレクトリ。

## 3. アカウント DB `data/accounts.sqlite3`

| テーブル | 列 |
|---|---|
| `users` | `id` INTEGER PK, `email` TEXT UNIQUE(小文字化して保存), `role` TEXT(`admin`/`organizer`), `disabled` INTEGER 0/1, `created` INTEGER ms |
| `credentials` | `id` INTEGER PK, `user_id`, `cred_id` TEXT UNIQUE(base64url), `pubkey` TEXT(SPKI DER の base64url), `alg` INTEGER(-7 / -257), `sign_count` INTEGER, `label` TEXT, `created`, `last_used` |
| `invites` | `token_hash` TEXT PK(sha256 hex), `user_id`, `expires` ms, `used` INTEGER NULL, `created` |
| `sessions` | `token_hash` TEXT PK(sha256 hex), `user_id`, `expires` ms, `created` |
| `challenges` | `id` TEXT PK(乱数), `challenge` TEXT(base64url 32バイト), `purpose`(`register`/`login`), `user_id` NULL, `expires` ms |
| `events` | `code` TEXT PK, `owner_id`, `name`, `created` ms(「自分のイベント」一覧用の索引。実体は `ev_<code>.sqlite3`) |
| `rate` | `k` TEXT, `win` INTEGER, `n` INTEGER, PK(`k`,`win`)(回数制限) |

- 招待トークン・セッショントークンは 32 バイト乱数の base64url。DB には sha256 だけ保存する。
- 招待の有効期限 24 時間・1回限り。管理者が同じ利用者に新しい招待を出すと古い未使用の招待は無効(`bootstrap` の招待は古いものを残す。4.1)。停止中の利用者の招待は無効(`invite-info` / `register-*` は 404 `invalid invite`)。
- セッション 30 日。クッキー `rf_session`: `HttpOnly`、`SameSite=Lax`、`Secure`(base_url が https のとき)、`Path` = アプリの基底パス(`base_url` のパス部分)。
- チャレンジは 5 分・1回限り(finish で必ず削除)。期限切れの行は適当な機会に掃除する。
- イベントの所有者はイベント DB の `meta.owner`(users.id)にも書く。

## 4. API

共通: 応答は従来どおり `{"ok":true,...}` / `{"ok":false,"error":"..."}`。POST は JSON ボディ(`Content-Type: application/json`)。
状態を変える操作はすべて POST。**POST で `Origin` ヘッダがあり、設定の origin と一致しなければ 403 `bad origin`**(CSRF 対策。`ingest.php` は対象外)。
未ログイン = 401 `login required`、権限不足 = 403 `forbidden`、回数制限 = 429 `too many requests`。
バイナリ(credential id・clientDataJSON など)は base64url(パディングなし)の文字列で送る。

操作ごとのエラー文言(画面はこの文字列で日本語の説明を出し分ける。`public/lib/webauthn-util.js` の `apiErrorText`、`entries.html`):

| 文言 | 状態 | 出る場面 |
|---|---|---|
| `unknown action` | 400 | `?a=` が知らない操作 |
| `method not allowed` | 405 | GET/POST の取り違え |
| `registration failed` | 400 | `register-finish` の検証失敗(チャレンジ不正・利用者の不一致・同じ credential id の重複を含む)。招待は使用済みにならない |
| `credential not found` | 404 | `credential-delete` で他人のもの・存在しない `id`(`id` は `credentials` 一覧が返す整数) |
| `invalid email` | 400 | `admin.php?a=invite` のメール形式不正 |
| `user not found` | 404 | `admin.php?a=disable` の対象なし |
| `cannot disable yourself` / `cannot reset yourself` | 400 | 管理者が自分自身を停止 / 初期化しようとした |
| `disabled required` | 400 | `disable` の `disabled` が真偽値でない |
| `event not found` | 404 | イベントが無い(従来どおり) |
| `cars required` / `invalid car number` / `too many entries` / `entry not found` | 400 / 400 / 400 / 404 | `entries.php`(空・形式違い・500 台超過・`reissue` の未登録ゼッケン) |

### 4.1 `api/auth.php`

操作はクエリ `?a=<name>`。

| 操作 | 入力 | 応答・動作 |
|---|---|---|
| `GET ?a=me` | - | `{ok, configured:bool, bootstrap:bool, user:{id,email,role}|null}`。`bootstrap` = パスキーを持つ管理者が1人もいない。未設定でも 200 で `configured:false` を返す(この操作だけ 503 にしない) |
| `POST ?a=bootstrap` | `{email}` | `bootstrap` が真のときだけ有効。`email` が `admin_emails` にあれば、admin 利用者を(無ければ)作り招待メールを送る。**応答は常に `{ok:true}`**(アドレスの当否を漏らさない)。IP ごとに 5 回 / 15 分。招待メールは宛先ごとに 1 通 / 10 分(超えた分は送らずに `{ok:true}`)。既存の未使用の招待は消さない(第三者が `bootstrap` を繰り返して、届いたリンクを無効にできないように) |
| `POST ?a=invite-info` | `{token}` | `{ok, email, role}`。無効・期限切れ・使用済みは 404 `invalid invite` |
| `POST ?a=register-options` | `{token}` または ログイン中(端末の追加) | `{ok, challengeId, publicKey}`(下記) |
| `POST ?a=register-finish` | `{challengeId, token?, label?, credential:{id, clientDataJSON, authenticatorData, publicKey, publicKeyAlgorithm}}` | 検証して保存。招待を使用済みにし、セッションを発行。`{ok, user}` |
| `POST ?a=login-options` | `{}` | `{ok, challengeId, publicKey}`。IP ごとに 30 回 / 5 分 |
| `POST ?a=login-finish` | `{challengeId, credential:{id, clientDataJSON, authenticatorData, signature, userHandle?}}` | 検証してセッションを発行。`{ok, user}`。失敗は 401 `login failed`(理由を細かく返さない) |
| `POST ?a=logout` | `{}` | セッションを消す。`{ok}` |
| `GET ?a=credentials` | ログイン中 | `{ok, credentials:[{id,label,created,lastUsed}]}`(自分のパスキー一覧) |
| `POST ?a=credential-delete` | `{id}` ログイン中 | 自分のパスキーを消す。最後の1個は消せない(400 `last credential`)。消したら本人のセッションを全部消し、この操作をした端末にだけ新しいセッションを出し直す(セッションはパスキーと結び付いていないので、失くした端末のログインもこれで切れる) |

`register-options` の `publicKey`:

```json
{
  "rp": {"id": "<rpId>", "name": "RallyFlare"},
  "user": {"id": "<users.id を文字列にして base64url>", "name": "<email>", "displayName": "<email>"},
  "challenge": "<base64url>",
  "pubKeyCredParams": [{"type":"public-key","alg":-7}, {"type":"public-key","alg":-257}],
  "authenticatorSelection": {"residentKey":"required", "userVerification":"required"},
  "excludeCredentials": [{"type":"public-key","id":"<base64url>"}],
  "attestation": "none",
  "timeout": 300000
}
```

`login-options` の `publicKey`: `{"challenge":"<base64url>", "rpId":"<rpId>", "userVerification":"required", "timeout":300000}`(`allowCredentials` なし = 端末内のパスキーを選ばせる)。

画面側は `challenge`・`user.id`・`excludeCredentials[].id` を ArrayBuffer に直して `navigator.credentials.create/get` に渡す。
登録時の `credential` は、`response.clientDataJSON`、`response.getAuthenticatorData()`、`response.getPublicKey()`(SPKI DER)、`response.getPublicKeyAlgorithm()` を base64url にして送る(attestationObject は送らない。サーバーは CBOR を読まない)。

サーバーの検証(`api/lib/webauthn.php`):

- 登録: `clientDataJSON.type === "webauthn.create"`、`challenge` 一致、`origin` 一致。`authenticatorData` の rpIdHash = sha256(rpId)、フラグ UP・UV・AT が立っている、attested credential data 内の credentialId が `credential.id` と一致。`publicKey` は `openssl_pkey_get_public` で読め、`alg` と種類が合う(-7 = EC P-256、-257 = RSA 2048bit 以上)。
- ログイン: `type === "webauthn.get"`、`challenge`・`origin` 一致、rpIdHash 一致、UP・UV が立っている。署名は `authenticatorData || sha256(clientDataJSON)` に対する SHA-256 署名(ES256 は DER 形式のまま `openssl_verify` に渡せる)。`signCount` は保存値と受信値が両方 0 より大きく、受信値 ≦ 保存値なら拒否。利用者が `disabled` なら拒否。

### 4.2 `api/admin.php`(admin のセッションが必要)

| 操作 | 入力 | 応答・動作 |
|---|---|---|
| `GET` | - | `{ok, users:[{id,email,role,disabled,credentials:<数>,invitePending:bool,events:<数>,created}]}` |
| `POST ?a=invite` | `{email, reset?:bool}` | 利用者が無ければ organizer で作る(`admin_emails` にあるアドレスは admin)。`reset` が真なら既存のパスキーとセッションを消す(自分自身は 400 `cannot reset yourself`。管理者の締め出し防止)。招待を発行してメールを送る。`{ok, link, mailed:bool, user}`(`link` は管理者が手渡しもできるように返す) |
| `POST ?a=disable` | `{id, disabled:bool}` | 停止 / 再開。停止時はセッションと未使用の招待を消す。自分自身は停止できない(400) |

招待メール: 件名「【RallyFlare】主催者アカウントの登録」、本文にリンク `<base_url>account.html?invite=<token>` と有効期限。`mb_send_mail` で送り、差出人は `mail_from`(エンベロープも `-f`)。`mail_mode` が `log` のときは送らずに `data/mail.log` へ1通1行の JSON(`{"t":ms,"to":..,"subject":..,"body":..}`)で追記する。

### 4.3 `api/event.php`

| 操作 | 入力 | 応答・動作 |
|---|---|---|
| `POST`(`a` なし) | `{name}` ログイン必須 | 従来どおり `{ok, code, orgKey, name, spec}`。所有者を記録 |
| `GET ?mine=1` | ログイン必須 | `{ok, events:[{code,name,created,orgKey,hasTrack,cars,entries,owner?}]}`。organizer は自分の分、admin は全件(`owner` = 所有者のメール) |
| `POST ?a=delete` | `{event}` 所有者か admin | イベント DB ファイルと索引を消す。`{ok}` |
| `GET ?event=CODE` | 公開 | 従来どおり `{ok, code, name, created, hasTrack, cars}` |
| `GET ?event=CODE&car=NO&token=TOKEN` | 公開 | 上に加えて `entryOk:bool`(その組が有効か。競技者画面が参加前に確かめる)。`entryOk` が偽の問い合わせは 4.5 の `ingest` の 403 と同じ枠で数え、超えたら 429 |

### 4.4 `api/entries.php`(イベントの所有者か admin のセッションが必要)

エントリーはイベント DB の `entries(car TEXT PRIMARY KEY, token TEXT NOT NULL, created INTEGER)`。テーブルは無ければ作る。
トークンは 16 バイト乱数の base64url(22文字)。印刷のため再表示するので平文で持つ(主催者キーと同じ扱い)。

| 操作 | 入力 | 応答・動作 |
|---|---|---|
| `GET ?event=CODE` | - | `{ok, name, entries:[{car, token, created, lastSeen}]}`。`lastSeen` = その車の最後の受信時刻 ms か null。並び順は登録順 |
| `POST ?a=add` | `{event, cars:["0","00","1",..]}` | 未登録のゼッケンだけ追加(既存はそのまま)。1イベント最大 500 台。`{ok, added:<数>, entries:[..]}` |
| `POST ?a=remove` | `{event, cars:[..]}` | 削除(以後その車の送信は 403)。受信済みの位置データは消さない。`{ok, removed, entries}` |
| `POST ?a=reissue` | `{event, car}` | トークンを作り直す(古い URL は無効)。`{ok, entries}` |

ゼッケンは従来どおり `^[A-Za-z0-9_-]{1,12}$` の文字列(末尾の改行も不可。PHP では `\z` で照合する)。**`"0"` と `"00"` は別の車**(数値にしない・大文字小文字も区別する)。

### 4.6 `api/track.php`(コース)

| 呼び出し | 認証 | 内容 |
|---|---|---|
| `GET ?event=CODE` | 公開 | `{ok, track, updated}`。競技者画面・管制コンソールが読む |
| `GET ?event=CODE&edit=1` | 所有者か admin のセッション | 同じ内容。コース登録画面が開く前に権限を確かめるのに使う。未ログイン 401 `login required`、他人のイベント 403 `forbidden` |
| `POST {event, track}` | 所有者か admin のセッション(Origin も確認) | バリデータを通して保存。不正な track-model は 422。**主催者キーでは保存できない**(`key` を送っても無視) |

`data/config.php` が無いと `edit=1` の GET と POST は 503 `not configured`。公開の GET は影響を受けない。

### 4.5 `api/ingest.php`

メッセージに `token` が必須になる(`batch` / `sos` / `ok` / `stop` 共通)。

```json
{"v":1, "type":"sos", "event":"DEMO26", "car":"00", "token":"<参加トークン>", "t":..., "lat":..., "lon":...}
```

- `entries` に `car` があり、`token` が `hash_equals` で一致するときだけ保存する。それ以外は 403 `invalid car token`(未登録ゼッケン・トークン違い・`entries` テーブルなしを区別しない)。
- 403 を返した IP は、5 分で 60 回を超えると 429(総当たり対策。成功した送信は数えない)。`event.php` の `entryOk` が偽の問い合わせも同じ枠で数える。

## 5. 画面

| 画面 | 内容 |
|---|---|
| `index.html` | 未ログイン: 「主催者ログイン(パスキー)」と「既存のイベントを開く(コード+主催者キー)」。ログイン中: イベント作成、自分のイベント一覧(管制 / コース登録 / エントリー / 削除)、admin なら管理画面へのリンク、ログアウト |
| `account.html` | `?invite=<token>`: 招待の確認 → パスキー登録。ログイン中: 自分のパスキー一覧・端末の追加・削除。`bootstrap` が真で未ログイン: 管理者メールの入力 → 招待メール送信 |
| `admin.html` | 利用者の一覧、招待(メール入力 → 送信+リンク表示)、パスキーの初期化つき再招待、停止 / 再開 |
| `entries.html?event=CODE` | ゼッケンの登録(範囲・特殊ゼッケン)、一覧(参加 URL・最終受信)、削除、再発行、印刷用シート(ゼッケン+QR) |
| `driver.html?event=&car=&token=` | URL のトークンで参加。手入力での参加は不可。403 を受けたら「参加URLが無効です」と表示して送信を止める(未送信の記録は端末に残す) |

検証用フック: `window.__rallyAccount` / `__rallyAdmin` / `__rallyEntries`(既存の `__rallyIndex` / `__rallyDriver` も維持)。

### 5.1 ゼッケンの入力書式(`public/lib/entry-list.js`)

`parseEntrySpec(text)` → `{cars: string[], errors: string[]}`。DOM を持たない純ロジック(classic script と CommonJS の両対応)。

- 区切りは `,` `、` 空白 改行。全角の英数字・`〜` `～` `~` `ー` `−` は半角(範囲は `-`)に正規化する。
- `数字-数字`(例 `1-60`)は範囲として連番に展開する。始点 ≦ 終点。`-` の前後の空白・タブは無視する(`1 - 60`、`1 〜 60` も範囲。改行は区切り)。
- `-` `_` だけの項目、`-` で始まる・終わる項目(`1-`、`-3`)は範囲の書き損じとしてエラー(車にしない)。
- 範囲の両端が同じ桁数で先頭が 0 のとき(例 `01-09`)は、その桁数でゼロ埋めして展開する。桁数が違うのに先頭 0 がある範囲(例 `01-100`)はエラー。
- それ以外の項目はそのまま1台(`0`、`00`、`000`、`S1`、`8A` など)。`^[A-Za-z0-9_-]{1,12}$` に合わなければエラー。
- 重複は最初の1つだけ残す(入力順を保つ)。合計 500 台を超えたらエラー。
- 例: `0, 00, 1-3, S1` → `["0","00","1","2","3","S1"]`

同じファイルに `compareCarNo(a, b)`(表示順: 数字として比べ、同値なら文字列長 → 文字列順。`0` < `00` < `1` < `2` < `10` < `8A` < `S1`)と
`driverUrl(baseHref, event, car, token)`(`driver.html?event=..&car=..&token=..` の絶対 URL)を置く。

## 6. テスト

- `harness/entry-list.mjs` — `parseEntrySpec` / `compareCarNo` / `driverUrl`。
- `harness/auth-api.mjs` — `php -S localhost:<空きポート> -t public` を一時データディレクトリ(`RALLYFLARE_DATA_DIR`、`mail_mode: log`)で起動し、Node 製のソフトウェア認証器(`harness/lib/soft-authn.mjs`。node:crypto で ES256 の鍵を作り clientDataJSON / authenticatorData / 署名を組み立てる)で一連の流れを実 API に通す。php が PATH に無ければスキップ。
- `tools/replay.mjs` — 同じソフトウェア認証器でログインしてイベントを作る。初回は `--invite <招待リンク>` で登録し、鍵を `.env.replay-passkey.json`(git 追跡外)に保存して以後使い回す。

## 7. 運用メモ

- パスキーはドメイン(rpId)に紐づく。サブドメインを変えると全員が再登録になる。
- 端末を失くした主催者には、管理者が「パスキーを初期化して再招待」する。
- 管理者が全パスキーを失った場合: SSH で `accounts.sqlite3` の該当 `credentials` 行を消すと `bootstrap` が真に戻り、管理者メール宛ての招待から再登録できる。
- 招待メールが届かないとき: 管理画面に表示されるリンクを手渡しする。初回(bootstrap)だけは画面にリンクが出ないので、一時的に `mail_mode` を `log` にして `data/mail.log` を読む。
