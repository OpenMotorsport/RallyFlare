<?php
/**
 * entries.php — エントリーリストと参加トークン(docs/auth.md 4.4。イベントの所有者か admin)
 *
 * GET ?event=CODE                  → {ok, name, entries:[{car, token, created, lastSeen}]}(登録順)
 * POST ?a=add      {event, cars}   → 未登録のゼッケンだけ追加。{ok, added, entries}
 * POST ?a=remove   {event, cars}   → 削除(受信済みの位置データは消さない)。{ok, removed, entries}
 * POST ?a=reissue  {event, car}    → トークンを作り直す。{ok, entries}
 *
 * ゼッケンは文字列のまま扱う("0" と "00" は別の車)。
 */

require __DIR__ . '/_lib.php';

$a = (string) ($_GET['a'] ?? '');
$method = $_SERVER['REQUEST_METHOD'];

if ($method === 'GET' && $a === '') {
    require_config();
    $user = require_login();
    $code = valid_code($_GET['event'] ?? null);
    $db = open_event($code);
    require_event_owner($user, $code, $db);
    json_out(['ok' => true, 'name' => meta_get($db, 'name'), 'entries' => list_entries($db)]);
}

if ($a !== '' && !in_array($a, ['add', 'remove', 'reissue'], true)) fail('unknown action');
if ($method !== 'POST') fail('method not allowed', 405);
if ($a === '') fail('unknown action'); // POST で a なし
require_config_post();
$user = require_login();
$body = read_json_body();
$code = valid_code($body['event'] ?? null);
$db = open_event($code);
require_event_owner($user, $code, $db);
ensure_entries_table($db);

/** cars 配列の検証(文字列のゼッケンだけ受け付ける。数値にしない) */
function body_cars($cars): array {
    if (!is_array($cars) || count($cars) === 0) fail('cars required');
    $out = [];
    $seen = [];
    foreach ($cars as $c) {
        if (!is_string($c) || !preg_match('/^[A-Za-z0-9_-]{1,12}\z/', $c)) fail('invalid car number');
        // 重複は1つに(キーに接頭辞を付けて "0" が整数キーにならないようにする)
        if (!isset($seen['c' . $c])) { $seen['c' . $c] = true; $out[] = $c; }
    }
    return $out;
}

if ($a === 'add') {
    $cars = body_cars($body['cars'] ?? null);
    $exists = $db->prepare('SELECT 1 FROM entries WHERE car = ?');
    $new = [];
    foreach ($cars as $c) {
        $exists->execute([$c]);
        if ($exists->fetchColumn() === false) $new[] = $c;
    }
    if (count_entries($db) + count($new) > RF_MAX_ENTRIES) fail('too many entries');
    $ins = $db->prepare('INSERT INTO entries (car, token, created) VALUES (?, ?, ?)');
    $now = now_ms();
    $db->beginTransaction();
    foreach ($new as $c) $ins->execute([$c, entry_token(), $now]);
    $db->commit();
    json_out(['ok' => true, 'added' => count($new), 'entries' => list_entries($db)]);
}

if ($a === 'remove') {
    $cars = body_cars($body['cars'] ?? null);
    $del = $db->prepare('DELETE FROM entries WHERE car = ?');
    $n = 0;
    $db->beginTransaction();
    foreach ($cars as $c) {
        $del->execute([$c]);
        $n += $del->rowCount();
    }
    $db->commit();
    json_out(['ok' => true, 'removed' => $n, 'entries' => list_entries($db)]);
}

// reissue
$car = $body['car'] ?? null;
if (!is_string($car) || !preg_match('/^[A-Za-z0-9_-]{1,12}\z/', $car)) fail('invalid car number');
$st = $db->prepare('UPDATE entries SET token = ? WHERE car = ?');
$st->execute([entry_token(), $car]);
if ($st->rowCount() === 0) fail('entry not found', 404);
json_out(['ok' => true, 'entries' => list_entries($db)]);
