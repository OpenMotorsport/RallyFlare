<?php
/**
 * event.php — イベント作成・一覧・削除・情報取得(docs/auth.md 4.3)
 *
 * POST {"name": "○○ラリー2026"}(ログイン必須)
 *   → {"ok":true, "code":"ABC234", "orgKey":"...", "name":..., "spec":...}
 *      code は競技者に配る公開ID、orgKey は主催者だけが持つ秘密キー。所有者を記録する
 *
 * GET ?mine=1(ログイン必須)
 *   → {"ok":true, "events":[{code,name,created,orgKey,hasTrack,cars,entries,owner?}]}
 *      organizer は自分の分、admin は全件(owner = 所有者のメール)
 *
 * POST ?a=delete {"event": CODE}(所有者か admin)
 *   → イベント DB ファイルと索引を消す。{"ok":true}
 *
 * GET ?event=CODE[&car=NO&token=TOKEN]
 *   → {"ok":true, "name":..., "created":..., "hasTrack":bool, "cars":int[, "entryOk":bool]} (公開情報)
 *      entryOk が偽の問い合わせは ingest の 403 と同じ回数制限で数える(5 分で 60 回超は 429)
 */

require __DIR__ . '/_lib.php';

$a = (string) ($_GET['a'] ?? '');

if ($_SERVER['REQUEST_METHOD'] === 'POST') {
    if ($a !== '' && $a !== 'delete') fail('unknown action');
    require_config_post();
    $user = require_login();
    $body = read_json_body();

    if ($a === 'delete') {
        $code = valid_code($body['event'] ?? null);
        $db = open_event($code);
        require_event_owner($user, $code, $db);
        $db = null; // ファイルを消す前に閉じる
        delete_event_files($code);
        unindex_event($code);
        json_out(['ok' => true]);
    }

    $name = trim((string) ($body['name'] ?? ''));
    if ($name === '' || mb_strlen($name) > 60) fail('name required (1-60 chars)');

    // 紛らわしい文字(0/O/1/I)を除いたコードを未使用になるまで生成
    $alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    $code = '';
    for ($try = 0; $try < 20; $try++) {
        $c = '';
        for ($i = 0; $i < 6; $i++) $c .= $alphabet[random_int(0, strlen($alphabet) - 1)];
        if (!is_file(event_path($c))) { $code = $c; break; }
    }
    if ($code === '') fail('could not allocate event code', 500);

    $orgKey = bin2hex(random_bytes(16));
    $db = create_event($code, $name, $orgKey, (int) $user['id']);
    index_event($code, (int) $user['id'], $name, (int) meta_get($db, 'created'));
    json_out(['ok' => true, 'code' => $code, 'orgKey' => $orgKey, 'name' => $name, 'spec' => LAP_SPEC_VERSION]);
}

if ($_SERVER['REQUEST_METHOD'] === 'GET') {
    if (isset($_GET['mine'])) {
        $user = require_login();
        $isAdmin = $user['role'] === 'admin';
        if ($isAdmin) {
            $st = accounts_db()->prepare('SELECT e.code, e.name, e.created, u.email FROM events e
                                          LEFT JOIN users u ON u.id = e.owner_id ORDER BY e.created DESC');
            $st->execute();
        } else {
            $st = accounts_db()->prepare('SELECT e.code, e.name, e.created, NULL AS email FROM events e
                                          WHERE e.owner_id = ? ORDER BY e.created DESC');
            $st->execute([(int) $user['id']]);
        }
        $events = [];
        foreach ($st->fetchAll(PDO::FETCH_ASSOC) as $r) {
            $path = event_path((string) $r['code']);
            if (!is_file($path)) continue; // 実体の無い索引は出さない
            $db = open_db($path);
            $ev = [
                'code' => (string) $r['code'],
                'name' => (string) $r['name'],
                'created' => (int) $r['created'],
                'orgKey' => meta_get($db, 'org_key'),
                'hasTrack' => (bool) $db->query('SELECT COUNT(*) FROM track')->fetchColumn(),
                'cars' => (int) $db->query('SELECT COUNT(DISTINCT car) FROM points')->fetchColumn(),
                'entries' => count_entries($db),
            ];
            if ($isAdmin) $ev['owner'] = $r['email'] === null ? null : (string) $r['email'];
            $events[] = $ev;
            $db = null;
        }
        json_out(['ok' => true, 'events' => $events]);
    }

    $code = valid_code($_GET['event'] ?? null);
    $db = open_event($code);
    $hasTrack = (bool) $db->query('SELECT COUNT(*) FROM track')->fetchColumn();
    $cars = (int) $db->query('SELECT COUNT(DISTINCT car) FROM points')->fetchColumn();
    $res = [
        'ok' => true,
        'code' => $code,
        'name' => meta_get($db, 'name'),
        'created' => (int) meta_get($db, 'created'),
        'hasTrack' => $hasTrack,
        'cars' => $cars,
    ];
    if (isset($_GET['car']) || isset($_GET['token'])) {
        $car = $_GET['car'] ?? null;
        $res['entryOk'] = is_string($car) && preg_match('/^[A-Za-z0-9_-]{1,12}\z/', $car) === 1
            && entry_valid($db, $car, $_GET['token'] ?? null);
        // 偽の組は ingest の 403 と同じ枠で数える(総当たり対策の抜け道にしない)
        if (!$res['entryOk'] && rate_hit('ingest:' . client_ip(), 5 * 60 * 1000, 60)) fail('too many requests', 429);
    }
    json_out($res);
}

fail('method not allowed', 405);
