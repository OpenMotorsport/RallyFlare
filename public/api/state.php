<?php
/**
 * state.php — 管制コンソール向けの増分ポーリングAPI(要・主催者キー)
 *
 * GET ?event=CODE&key=ORGKEY[&sinceP=<点ID>][&sinceE=<イベントID>][&init=1]
 *   → {"ok":true,"now":ms,"points":[[id,car,t,lat,lon,spd,acc,received],..],"events":[..]}
 *      init=1 のときは name / spec / track と、15分より古い分を代表する latest(1台1点)も返す
 */

require __DIR__ . '/_lib.php';

if ($_SERVER['REQUEST_METHOD'] !== 'GET') fail('method not allowed', 405);

$code = valid_code($_GET['event'] ?? null);
$db = open_event($code);
require_key($db, $_GET['key'] ?? null);
$now = now_ms();

// ---- 増分ポーリング ----
$sinceP = isset($_GET['sinceP']) ? (int) $_GET['sinceP'] : 0;
$sinceE = isset($_GET['sinceE']) ? (int) $_GET['sinceE'] : 0;
$init = isset($_GET['init']);

$res = ['ok' => true, 'now' => $now];

if ($init) {
    $res['name'] = meta_get($db, 'name');
    $res['spec'] = (int) meta_get($db, 'spec');
    $trackJson = $db->query('SELECT json FROM track WHERE id = 1')->fetchColumn();
    $res['track'] = $trackJson === false ? null : json_decode((string) $trackJson, true);
    // 検知ウォームアップ用: 直近15分の履歴だけ返し、それ以前は「最新1点/台」を返す
    $cut = $now - 15 * 60 * 1000;
    $sinceP = 0;
    $sinceE = 0;
    $st = $db->prepare('SELECT MAX(id) FROM points WHERE received < ?');
    $st->execute([$cut]);
    $oldMax = (int) $st->fetchColumn();
    if ($oldMax > 0) {
        $sinceP = $oldMax; // 15分より古い点は下の latest で代表させる
        $latest = $db->prepare('SELECT p.id, p.car, p.t, p.lat, p.lon, p.spd, p.acc, p.received
                                FROM points p
                                JOIN (SELECT car, MAX(id) AS mid FROM points WHERE id <= ? GROUP BY car) m
                                  ON p.id = m.mid');
        $latest->execute([$oldMax]);
        $res['latest'] = array_map('point_row', $latest->fetchAll(PDO::FETCH_NUM));
    }
}

function point_row(array $r): array {
    return [(int) $r[0], (string) $r[1], (int) $r[2], (float) $r[3], (float) $r[4],
            $r[5] === null ? null : (float) $r[5], $r[6] === null ? null : (float) $r[6], (int) $r[7]];
}

$st = $db->prepare('SELECT id, car, t, lat, lon, spd, acc, received FROM points
                    WHERE id > ? ORDER BY id LIMIT ' . LAP_STATE_MAX_ROWS);
$st->execute([$sinceP]);
$res['points'] = array_map('point_row', $st->fetchAll(PDO::FETCH_NUM));

$st = $db->prepare('SELECT id, car, t, type, lat, lon, payload, received FROM events
                    WHERE id > ? ORDER BY id LIMIT 500');
$st->execute([$sinceE]);
$res['events'] = array_map(function (array $r) {
    return [(int) $r[0], (string) $r[1], (int) $r[2], (string) $r[3],
            $r[4] === null ? null : (float) $r[4], $r[5] === null ? null : (float) $r[5],
            $r[6] === null ? null : json_decode((string) $r[6], true), (int) $r[7]];
}, $st->fetchAll(PDO::FETCH_NUM));

json_out($res);
