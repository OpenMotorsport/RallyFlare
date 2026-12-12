<?php
/**
 * ingest.php — テレメトリ受信(telemetry-proto / docs/rally-mvp.md 7.1)
 *
 * 同一メッセージ形式・別トランスポートの「HTTP POST」実装。
 *   正常系低頻度: {"v":1,"type":"batch","event":..,"car":..,"points":[{t,lat,lon,spd,hdg,acc}..]}
 *   異常即時:    {"v":1,"type":"sos"|"ok"|"stop","event":..,"car":..,"t":..,"lat":..,"lon":..,...}
 *
 * 参加トークン必須(docs/auth.md 4.5): entries に car があり token が一致するときだけ保存する。
 * それ以外は 403 invalid car token。403 を返した IP は 5 分で 60 回を超えると 429(成功は数えない)。
 * Origin 検査は対象外。
 */

require __DIR__ . '/_lib.php';

if ($_SERVER['REQUEST_METHOD'] !== 'POST') fail('method not allowed', 405);

$m = read_json_body();
if (($m['v'] ?? null) !== 1) fail('unsupported message version');
$code = valid_code($m['event'] ?? null);
$car = valid_car($m['car'] ?? null);
$type = $m['type'] ?? '';
$db = open_event($code);
if (!entry_valid($db, $car, $m['token'] ?? null)) {
    if (rate_hit('ingest:' . client_ip(), 5 * 60 * 1000, 60)) fail('too many requests', 429);
    fail('invalid car token', 403);
}
$now = now_ms();

/** 数値フィールドの取り出し(なければnull) */
function numf($arr, string $k): ?float {
    return isset($arr[$k]) && is_numeric($arr[$k]) ? (float) $arr[$k] : null;
}

if ($type === 'batch') {
    $points = $m['points'] ?? null;
    if (!is_array($points) || count($points) === 0) fail('points required');
    if (count($points) > LAP_MAX_BATCH_POINTS) fail('too many points');
    $st = $db->prepare('INSERT INTO points (car, t, lat, lon, spd, hdg, acc, received)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    $db->beginTransaction();
    $n = 0;
    foreach ($points as $p) {
        if (!is_array($p)) continue;
        $t = isset($p['t']) && is_numeric($p['t']) ? (int) $p['t'] : null;
        $lat = numf($p, 'lat');
        $lon = numf($p, 'lon');
        if ($t === null || $lat === null || $lon === null) continue;
        if ($lat < -90 || $lat > 90 || $lon < -180 || $lon > 180) continue;
        $st->execute([$car, $t, $lat, $lon, numf($p, 'spd'), numf($p, 'hdg'), numf($p, 'acc'), $now]);
        $n++;
    }
    $db->commit();
    json_out(['ok' => true, 'stored' => $n, 'now' => $now]);
}

if ($type === 'sos' || $type === 'ok' || $type === 'stop') {
    $t = isset($m['t']) && is_numeric($m['t']) ? (int) $m['t'] : $now;
    $payload = [];
    foreach (['trigger', 'stopSec'] as $k) {
        if (isset($m[$k])) $payload[$k] = $m[$k];
    }
    $st = $db->prepare('INSERT INTO events (car, t, type, lat, lon, payload, received)
                        VALUES (?, ?, ?, ?, ?, ?, ?)');
    $st->execute([$car, $t, $type, numf($m, 'lat'), numf($m, 'lon'),
                  $payload ? json_encode($payload) : null, $now]);
    json_out(['ok' => true, 'now' => $now]);
}

fail('unknown message type');
