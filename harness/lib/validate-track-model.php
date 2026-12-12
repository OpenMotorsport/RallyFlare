<?php
// harness/lib/validate-track-model.php — 標準入力の JSON 配列(track-model の列)を
// public/api/lib/track_model.php の validate_track_model に通し、各要素のエラー配列を JSON で返す。
declare(strict_types=1);
require __DIR__ . '/../../public/api/lib/track_model.php';
$in = json_decode((string) stream_get_contents(STDIN), true);
echo json_encode(array_map('validate_track_model', is_array($in) ? $in : []), JSON_UNESCAPED_UNICODE);
