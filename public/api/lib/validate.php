<?php
/**
 * lib/validate.php — 入力検証(イベントコード・ゼッケン)。track-model の検証は lib/track_model.php。
 */
declare(strict_types=1);

/** イベントコードの検証(紛らわしい文字を除いた大文字英数) */
function valid_code($c): string {
    if (!is_string($c)) fail('event code required');
    $c = strtoupper(trim($c));
    if (!preg_match('/^[A-Z0-9]{4,12}\z/', $c)) fail('invalid event code');
    return $c;
}

/** 車両番号の検証 */
function valid_car($c): string {
    if (is_int($c)) $c = (string) $c;
    if (!is_string($c)) fail('car required');
    $c = trim($c);
    if (!preg_match('/^[A-Za-z0-9_-]{1,12}\z/', $c)) fail('invalid car number');
    return $c;
}
