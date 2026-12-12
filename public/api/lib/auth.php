<?php
/**
 * lib/auth.php — 認証(主催者キー。管制スタッフ用で従来どおり)。
 * アカウント(パスキー)のセッション認証 require_login / require_admin は lib/accounts.php。
 */
declare(strict_types=1);

/** 主催者キーの検証(タイミングセーフ比較) */
function require_key(PDO $db, $key): void {
    $stored = meta_get($db, 'org_key');
    if (!is_string($key) || $stored === null || !hash_equals($stored, $key)) {
        fail('invalid organizer key', 403);
    }
}
