<?php
/**
 * _lib.php — サーバー API の共通ライブラリ集約。
 *
 * 各エンドポイント(auth / admin / entries / event / ingest / state / track.php)はこれを require するだけでよい。
 * 中身は lib/ 配下に関心別で分けてある。
 */
declare(strict_types=1);

require __DIR__ . '/lib/http.php';        // 定数 + json_out/fail/now_ms/read_json_body
require __DIR__ . '/lib/validate.php';    // valid_code/valid_car(汎用入力)
require __DIR__ . '/lib/storage.php';     // SQLite ストレージ(1イベント=1ファイル)
require __DIR__ . '/lib/auth.php';        // require_key(主催者キー認証)
require __DIR__ . '/lib/track_model.php'; // validate_track_model(SSエリア Polygon / 地点 Point の検証)
require __DIR__ . '/lib/config.php';      // data/config.php(origin・rpId・未設定なら 503)
require __DIR__ . '/lib/accounts.php';    // accounts.sqlite3(利用者・招待・セッション・チャレンジ・回数制限)
require __DIR__ . '/lib/webauthn.php';    // パスキーの検証
require __DIR__ . '/lib/mail.php';        // 招待メール
require __DIR__ . '/lib/entries.php';     // エントリーリストと参加トークン
