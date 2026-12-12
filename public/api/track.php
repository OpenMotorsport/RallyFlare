<?php
/**
 * track.php — track-model(コース定義)の取得・保存
 *
 * GET ?event=CODE          → {"ok":true,"track":<FeatureCollection>|null}(公開: 競技者画面も使う)
 * GET ?event=CODE&edit=1   → 同じ内容。ただしイベントの所有者か admin のセッションが必要(コース登録画面が開く前に確かめる)
 * POST {"event":..,"track":<FeatureCollection>} → バリデータを通して保存。イベントの所有者か admin のセッションが必要
 *      (docs/auth.md 4.6。主催者キーでは保存できない。未ログイン 401 login required / 他人のイベント 403 forbidden)
 */

require __DIR__ . '/_lib.php';

if ($_SERVER['REQUEST_METHOD'] === 'GET') {
    $code = valid_code($_GET['event'] ?? null);
    if (isset($_GET['edit'])) {
        require_config();
        $user = require_login();
        $db = open_event($code);
        require_event_owner($user, $code, $db);
    } else {
        $db = open_event($code);
    }
    $json = $db->query('SELECT json, updated FROM track WHERE id = 1')->fetch(PDO::FETCH_ASSOC);
    json_out([
        'ok' => true,
        'track' => $json ? json_decode($json['json'], true) : null,
        'updated' => $json ? (int) $json['updated'] : null,
    ]);
}

if ($_SERVER['REQUEST_METHOD'] === 'POST') {
    require_config_post();
    $user = require_login();
    $body = read_json_body();
    $code = valid_code($body['event'] ?? null);
    $db = open_event($code);
    require_event_owner($user, $code, $db);

    $tm = $body['track'] ?? null;
    $errs = validate_track_model($tm);
    if ($errs) json_out(['ok' => false, 'error' => 'track-model validation failed', 'details' => $errs], 422);

    $st = $db->prepare('INSERT INTO track (id, json, updated) VALUES (1, ?, ?)
                        ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated = excluded.updated');
    $st->execute([json_encode($tm, JSON_UNESCAPED_UNICODE), now_ms()]);
    json_out(['ok' => true]);
}

fail('method not allowed', 405);
