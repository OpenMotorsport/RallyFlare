<?php
/**
 * lib/entries.php — エントリーリストと参加トークン(docs/auth.md 4.4 / 4.5)。
 *
 * イベント DB の entries(car TEXT PRIMARY KEY, token TEXT NOT NULL, created INTEGER)。
 * トークンは 16 バイト乱数の base64url(22文字)。印刷のため再表示するので平文で持つ。
 */
declare(strict_types=1);

const RF_MAX_ENTRIES = 500; // 1イベントの最大台数

function ensure_entries_table(PDO $db): void {
    $db->exec('CREATE TABLE IF NOT EXISTS entries (car TEXT PRIMARY KEY, token TEXT NOT NULL, created INTEGER)');
}

function has_entries_table(PDO $db): bool {
    $st = $db->prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
    $st->execute(['entries']);
    return $st->fetchColumn() !== false;
}

function entry_token(): string {
    return random_token(16);
}

/** ゼッケンと参加トークンの組が有効か(未登録・トークン違い・テーブルなしは区別しない) */
function entry_valid(PDO $db, string $car, $token): bool {
    if (!is_string($token) || $token === '' || !has_entries_table($db)) return false;
    $st = $db->prepare('SELECT token FROM entries WHERE car = ?');
    $st->execute([$car]);
    $stored = $st->fetchColumn();
    return $stored !== false && hash_equals((string) $stored, $token);
}

function count_entries(PDO $db): int {
    if (!has_entries_table($db)) return 0;
    return (int) $db->query('SELECT COUNT(*) FROM entries')->fetchColumn();
}

/** 一覧(登録順)。lastSeen = その車の最後の受信時刻 ms か null */
function list_entries(PDO $db): array {
    ensure_entries_table($db);
    $rows = $db->query('SELECT e.car, e.token, e.created,
            MAX(COALESCE((SELECT MAX(received) FROM points p WHERE p.car = e.car), 0),
                COALESCE((SELECT MAX(received) FROM events v WHERE v.car = e.car), 0)) AS last_seen
        FROM entries e ORDER BY e.rowid')->fetchAll(PDO::FETCH_ASSOC);
    return array_map(function (array $r) {
        $ls = (int) $r['last_seen'];
        return [
            'car' => (string) $r['car'],
            'token' => (string) $r['token'],
            'created' => $r['created'] === null ? null : (int) $r['created'],
            'lastSeen' => $ls > 0 ? $ls : null,
        ];
    }, $rows);
}
