<?php
/**
 * lib/http.php — 定数 + HTTP 入出力(JSON API 共通)。
 */
declare(strict_types=1);

const LAP_SPEC_VERSION = 1;        // メッセージ/保存形式のバージョン(イベント作成時に埋め込む)
const LAP_MAX_BODY = 524288;       // リクエストボディ上限 512KB
const LAP_MAX_BATCH_POINTS = 1000; // 1バッチの最大点数
const LAP_STATE_MAX_ROWS = 8000;   // state 応答の最大行数

function json_out($data, int $code = 200): void {
    http_response_code($code);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    echo json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

function fail(string $msg, int $code = 400): void {
    json_out(['ok' => false, 'error' => $msg], $code);
}

function now_ms(): int {
    return (int) round(microtime(true) * 1000);
}

/** JSONボディを読む(サイズ上限つき) */
function read_json_body(): array {
    $raw = file_get_contents('php://input', false, null, 0, LAP_MAX_BODY + 1);
    if ($raw === false || $raw === '') fail('empty body');
    if (strlen($raw) > LAP_MAX_BODY) fail('body too large', 413);
    $data = json_decode($raw, true);
    if (!is_array($data)) fail('invalid JSON');
    return $data;
}
