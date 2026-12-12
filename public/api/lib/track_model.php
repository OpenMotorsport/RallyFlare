<?php
/**
 * lib/track_model.php — track-model バリデータ(PHP側)。
 * JS側(js/geo.js の validateTrackModel)と同じ判定の二重実装。片方を変えたら必ずもう片方も変える。
 * 一致は harness/vectors/track-model.json の共有ベクタで検査する(node harness/track-model.mjs)。
 * エラー文言・エラーの出る順序まで JS と一致させること。
 *   kind: "special" = SSエリア。Polygon・リング1本(穴なし)・閉じている・4〜200点
 *   kind: "poi"     = 地点(S / F / SP など)。Point
 * LineString は受け付けない(走行ルートを保持しないため)。
 *
 * JSON を連想配列で受けるので、JS の「配列 / オブジェクト」の区別は array_is_list で再現する。
 * JS で配列にプロパティ参照すると undefined になるのと同じく、tm_get はリストに対して null を返す。
 */
declare(strict_types=1);

const TRACK_MAX_RING_POINTS = 200;

// array_is_list は PHP 8.1 から。8.0 でも動かすための代替
if (!function_exists('array_is_list')) {
    function array_is_list(array $a): bool {
        $i = 0;
        foreach ($a as $k => $_) {
            if ($k !== $i++) return false;
        }
        return true;
    }
}

function tm_get($x, string $k) {
    return is_array($x) && !array_is_list($x) ? ($x[$k] ?? null) : null;
}

function tm_is_num($x): bool {
    return is_int($x) || is_float($x);
}

function tm_is_lonlat($c): bool {
    return is_array($c) && array_is_list($c) && count($c) >= 2
        && tm_is_num($c[0]) && tm_is_num($c[1])
        && $c[0] >= -180 && $c[0] <= 180 && $c[1] >= -90 && $c[1] <= 90;
}

function validate_track_model($tm): array {
    $errs = [];
    if (!is_array($tm)) return ['track-model must be an object'];
    $v = tm_get($tm, 'v');
    if (!(tm_is_num($v) && $v == 1)) $errs[] = 'v must be 1';
    if (tm_get($tm, 'type') !== 'FeatureCollection') $errs[] = 'type must be FeatureCollection';
    $features = tm_get($tm, 'features');
    if (!is_array($features) || !array_is_list($features) || count($features) === 0) {
        $errs[] = 'features must be a non-empty array';
        return $errs;
    }
    if (count($features) > 200) $errs[] = 'too many features';
    $ss = 0;
    foreach ($features as $i => $f) {
        $p = is_array($f) ? tm_get($f, 'properties') : null;
        $g = is_array($f) ? tm_get($f, 'geometry') : null;
        if (!is_array($p) || !is_array($g)) { $errs[] = "feature[$i]: properties/geometry required"; continue; }
        $kind = tm_get($p, 'kind');
        $id = tm_get($p, 'id');
        if (!is_string($id) || $id === '') $errs[] = "feature[$i]: id required";
        $gtype = tm_get($g, 'type');
        if ($kind === 'special') {
            $ss++;
            if ($gtype !== 'Polygon') { $errs[] = "feature[$i]: geometry must be Polygon"; continue; }
            $rings = tm_get($g, 'coordinates');
            if (!is_array($rings) || !array_is_list($rings) || count($rings) !== 1
                || !is_array($rings[0]) || !array_is_list($rings[0])) {
                $errs[] = "feature[$i]: polygon must have exactly one ring";
                continue;
            }
            $ring = $rings[0];
            $n = count($ring);
            if ($n < 4) { $errs[] = "feature[$i]: ring must have >= 4 points"; continue; }
            if ($n > TRACK_MAX_RING_POINTS) { $errs[] = "feature[$i]: too many points"; continue; }
            $bad = false;
            for ($j = 0; $j < $n; $j++) {
                if (!tm_is_lonlat($ring[$j])) {
                    $errs[] = "feature[$i]: coordinates[$j] must be [lon, lat] (WGS84)";
                    $bad = true;
                    break;
                }
            }
            if ($bad) continue;
            $a = $ring[0];
            $z = $ring[$n - 1];
            if ($a[0] != $z[0] || $a[1] != $z[1]) $errs[] = "feature[$i]: ring must be closed";
        } elseif ($kind === 'poi') {
            if ($gtype !== 'Point') { $errs[] = "feature[$i]: geometry must be Point"; continue; }
            if (!tm_is_lonlat(tm_get($g, 'coordinates'))) $errs[] = "feature[$i]: coordinates must be [lon, lat] (WGS84)";
        } else {
            $errs[] = "feature[$i]: kind must be special|poi";
        }
    }
    if ($ss === 0) $errs[] = 'at least one special (SS) area required';
    return $errs;
}
