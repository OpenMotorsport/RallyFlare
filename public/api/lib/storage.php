<?php
/**
 * lib/storage.php — ストレージ(1イベント = 1 SQLite ファイル)。
 * イベント終了後はファイルを消すだけで片付く。
 */
declare(strict_types=1);

/**
 * データディレクトリ。環境変数 RALLYFLARE_DATA_DIR があればそれ(テスト用)、
 * 無ければ api/ の隣の data/(.htaccess で直接アクセスを拒否している)
 */
function data_dir(): string {
    $env = getenv('RALLYFLARE_DATA_DIR');
    $dir = (is_string($env) && $env !== '') ? rtrim($env, '/\\') : dirname(__DIR__) . '/../data';
    if (!is_dir($dir)) {
        if (!@mkdir($dir, 0755, true)) {
            fail('data directory is not writable', 500);
        }
    }
    return $dir;
}

function event_path(string $code): string {
    return data_dir() . '/ev_' . $code . '.sqlite3';
}

function open_db(string $path): PDO {
    $db = new PDO('sqlite:' . $path);
    $db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
    $db->exec('PRAGMA busy_timeout = 5000');
    $db->exec('PRAGMA synchronous = NORMAL');
    return $db;
}

/** 既存イベントを開く(なければ404) */
function open_event(string $code): PDO {
    $path = event_path($code);
    if (!is_file($path)) fail('event not found', 404);
    return open_db($path);
}

/** イベントの新規作成($ownerId = 所有者の users.id。meta.owner に書く) */
function create_event(string $code, string $name, string $orgKey, ?int $ownerId = null): PDO {
    $path = event_path($code);
    $db = open_db($path);
    $db->exec('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
    $db->exec('CREATE TABLE IF NOT EXISTS points (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        car TEXT NOT NULL,
        t INTEGER NOT NULL,
        lat REAL NOT NULL,
        lon REAL NOT NULL,
        spd REAL,
        hdg REAL,
        acc REAL,
        received INTEGER NOT NULL)');
    $db->exec('CREATE INDEX IF NOT EXISTS idx_points_car ON points(car, id)');
    $db->exec('CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        car TEXT NOT NULL,
        t INTEGER NOT NULL,
        type TEXT NOT NULL,
        lat REAL,
        lon REAL,
        payload TEXT,
        received INTEGER NOT NULL)');
    $db->exec('CREATE TABLE IF NOT EXISTS track (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        json TEXT NOT NULL,
        updated INTEGER NOT NULL)');
    $st = $db->prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)');
    foreach ([
        ['spec', (string) LAP_SPEC_VERSION],
        ['code', $code],
        ['name', $name],
        ['org_key', $orgKey],
        ['created', (string) now_ms()],
    ] as $kv) {
        $st->execute($kv);
    }
    if ($ownerId !== null) $st->execute(['owner', (string) $ownerId]);
    return $db;
}

/** イベント DB ファイルを消す(-wal / -shm があればそれも)。呼ぶ前に PDO を閉じておくこと */
function delete_event_files(string $code): void {
    $path = event_path($code);
    foreach ([$path, $path . '-wal', $path . '-shm'] as $f) {
        if (is_file($f) && !@unlink($f)) fail('could not delete event', 500);
    }
}

function meta_get(PDO $db, string $k): ?string {
    $st = $db->prepare('SELECT v FROM meta WHERE k = ?');
    $st->execute([$k]);
    $v = $st->fetchColumn();
    return $v === false ? null : (string) $v;
}
