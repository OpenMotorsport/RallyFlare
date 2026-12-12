<?php
/**
 * lib/accounts.php — アカウント DB data/accounts.sqlite3(docs/auth.md 3章)。
 *
 * 利用者・パスキー・招待・セッション・チャレンジ・イベント索引・回数制限。
 * 招待トークンとセッショントークンは DB に sha256 だけ保存する。
 */
declare(strict_types=1);

const RF_INVITE_TTL = 24 * 3600 * 1000;      // 招待 24 時間
const RF_SESSION_TTL = 30 * 24 * 3600 * 1000; // セッション 30 日
const RF_CHALLENGE_TTL = 5 * 60 * 1000;       // チャレンジ 5 分
const RF_SESSION_COOKIE = 'rf_session';

function b64url_encode(string $bin): string {
    return rtrim(strtr(base64_encode($bin), '+/', '-_'), '=');
}

/**
 * base64url(パディングなし)の厳密な復号。不正なら null。
 * 使える文字・長さ・余りビットが 0 であること(正規形)まで確かめる。
 */
function b64url_decode($s): ?string {
    if (!is_string($s) || !preg_match('/^[A-Za-z0-9_-]*\z/', $s)) return null;
    if (strlen($s) % 4 === 1) return null;
    $bin = base64_decode(strtr($s, '-_', '+/') . str_repeat('=', (4 - strlen($s) % 4) % 4), true);
    if ($bin === false) return null;
    if (b64url_encode($bin) !== $s) return null;
    return $bin;
}

/** 32 バイト乱数の base64url */
function random_token(int $bytes = 32): string {
    return b64url_encode(random_bytes($bytes));
}

function token_hash(string $token): string {
    return hash('sha256', $token);
}

/** アカウント DB を開く(無ければ作る) */
function accounts_db(): PDO {
    static $db = null;
    if ($db !== null) return $db;
    $db = open_db(data_dir() . '/accounts.sqlite3');
    $db->exec('CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL,
        disabled INTEGER NOT NULL DEFAULT 0,
        created INTEGER NOT NULL)');
    $db->exec('CREATE TABLE IF NOT EXISTS credentials (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL,
        cred_id TEXT NOT NULL UNIQUE,
        pubkey TEXT NOT NULL,
        alg INTEGER NOT NULL,
        sign_count INTEGER NOT NULL DEFAULT 0,
        label TEXT,
        created INTEGER NOT NULL,
        last_used INTEGER)');
    $db->exec('CREATE TABLE IF NOT EXISTS invites (
        token_hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL,
        expires INTEGER NOT NULL,
        used INTEGER,
        created INTEGER NOT NULL)');
    $db->exec('CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL,
        expires INTEGER NOT NULL,
        created INTEGER NOT NULL)');
    $db->exec('CREATE TABLE IF NOT EXISTS challenges (
        id TEXT PRIMARY KEY,
        challenge TEXT NOT NULL,
        purpose TEXT NOT NULL,
        user_id INTEGER,
        expires INTEGER NOT NULL)');
    $db->exec('CREATE TABLE IF NOT EXISTS events (
        code TEXT PRIMARY KEY,
        owner_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        created INTEGER NOT NULL)');
    $db->exec('CREATE TABLE IF NOT EXISTS rate (
        k TEXT NOT NULL,
        win INTEGER NOT NULL,
        n INTEGER NOT NULL,
        PRIMARY KEY (k, win))');
    return $db;
}

/** 期限切れの行を掃除する(チャレンジ・セッション・招待・回数制限) */
function accounts_cleanup(): void {
    $db = accounts_db();
    $now = now_ms();
    $db->prepare('DELETE FROM challenges WHERE expires < ?')->execute([$now]);
    $db->prepare('DELETE FROM sessions WHERE expires < ?')->execute([$now]);
    $db->prepare('DELETE FROM invites WHERE expires < ?')->execute([$now - RF_INVITE_TTL]);
    $db->prepare('DELETE FROM rate WHERE win < ?')->execute([$now - 3600 * 1000]);
}

// ---- 回数制限 ----

/** 固定窓で1回数える。窓内の回数が $limit を超えたら true */
function rate_hit(string $key, int $windowMs, int $limit): bool {
    $db = accounts_db();
    $win = intdiv(now_ms(), $windowMs) * $windowMs;
    $db->prepare('INSERT INTO rate (k, win, n) VALUES (?, ?, 1)
                  ON CONFLICT(k, win) DO UPDATE SET n = n + 1')->execute([$key, $win]);
    $st = $db->prepare('SELECT n FROM rate WHERE k = ? AND win = ?');
    $st->execute([$key, $win]);
    return (int) $st->fetchColumn() > $limit;
}

function client_ip(): string {
    return (string) ($_SERVER['REMOTE_ADDR'] ?? '');
}

// ---- 利用者 ----

function user_public(array $u): array {
    return ['id' => (int) $u['id'], 'email' => (string) $u['email'], 'role' => (string) $u['role']];
}

function find_user_by_id(int $id): ?array {
    $st = accounts_db()->prepare('SELECT * FROM users WHERE id = ?');
    $st->execute([$id]);
    $u = $st->fetch(PDO::FETCH_ASSOC);
    return $u === false ? null : $u;
}

function find_user_by_email(string $email): ?array {
    $st = accounts_db()->prepare('SELECT * FROM users WHERE email = ?');
    $st->execute([strtolower($email)]);
    $u = $st->fetch(PDO::FETCH_ASSOC);
    return $u === false ? null : $u;
}

function create_user(string $email, string $role): array {
    $db = accounts_db();
    $db->prepare('INSERT INTO users (email, role, disabled, created) VALUES (?, ?, 0, ?)')
       ->execute([strtolower($email), $role, now_ms()]);
    return find_user_by_id((int) $db->lastInsertId());
}

/** メールアドレスの検証(小文字化して返す。不正なら null) */
function normalize_email($email): ?string {
    if (!is_string($email)) return null;
    $e = strtolower(trim($email));
    if ($e === '' || strlen($e) > 254 || filter_var($e, FILTER_VALIDATE_EMAIL) === false) return null;
    return $e;
}

/** パスキーを持つ管理者が1人もいないか */
function is_bootstrap(): bool {
    $n = accounts_db()->query("SELECT COUNT(*) FROM users u
        WHERE u.role = 'admin' AND EXISTS (SELECT 1 FROM credentials c WHERE c.user_id = u.id)")->fetchColumn();
    return (int) $n === 0;
}

// ---- 招待 ----

/**
 * 招待を発行して平文トークンを返す。
 * $revokeOld が真なら同じ利用者の古い未使用の招待は無効にする(管理者の招待)。bootstrap は残す。
 */
function issue_invite(int $userId, bool $revokeOld = true): string {
    $db = accounts_db();
    $now = now_ms();
    if ($revokeOld) delete_user_invites($userId);
    $token = random_token(32);
    $db->prepare('INSERT INTO invites (token_hash, user_id, expires, used, created) VALUES (?, ?, ?, NULL, ?)')
       ->execute([token_hash($token), $userId, $now + RF_INVITE_TTL, $now]);
    return $token;
}

/** 有効な招待(未使用・期限内・利用者が停止中でない)の利用者。無ければ null */
function find_invite_user($token): ?array {
    if (!is_string($token) || $token === '' || strlen($token) > 200) return null;
    $st = accounts_db()->prepare('SELECT user_id FROM invites WHERE token_hash = ? AND used IS NULL AND expires > ?');
    $st->execute([token_hash($token), now_ms()]);
    $uid = $st->fetchColumn();
    if ($uid === false) return null;
    $u = find_user_by_id((int) $uid);
    if ($u === null || (int) $u['disabled'] !== 0) return null;
    return $u;
}

function delete_user_invites(int $userId): void {
    accounts_db()->prepare('DELETE FROM invites WHERE user_id = ? AND used IS NULL')->execute([$userId]);
}

function mark_invite_used(string $token): void {
    accounts_db()->prepare('UPDATE invites SET used = ? WHERE token_hash = ?')
                 ->execute([now_ms(), token_hash($token)]);
}

function invite_link(array $cfg, string $token): string {
    return $cfg['base_url'] . 'account.html?invite=' . rawurlencode($token);
}

// ---- セッション ----

function session_cookie(array $cfg, string $value, int $expiresSec): void {
    setcookie(RF_SESSION_COOKIE, $value, [
        'expires' => $expiresSec,
        'path' => $cfg['base_path'],
        'secure' => $cfg['secure'],
        'httponly' => true,
        'samesite' => 'Lax',
    ]);
}

/** セッションを発行してクッキーを付ける(リクエストに古いセッションがあれば消す) */
function issue_session(array $cfg, int $userId): void {
    $db = accounts_db();
    $now = now_ms();
    $old = $_COOKIE[RF_SESSION_COOKIE] ?? null;
    if (is_string($old) && $old !== '') {
        $db->prepare('DELETE FROM sessions WHERE token_hash = ?')->execute([token_hash($old)]);
    }
    $token = random_token(32);
    $expires = $now + RF_SESSION_TTL;
    $db->prepare('INSERT INTO sessions (token_hash, user_id, expires, created) VALUES (?, ?, ?, ?)')
       ->execute([token_hash($token), $userId, $expires, $now]);
    session_cookie($cfg, $token, intdiv($expires, 1000));
}

/** ログアウト(セッション行を消しクッキーを無効にする) */
function end_session(array $cfg): void {
    $t = $_COOKIE[RF_SESSION_COOKIE] ?? null;
    if (is_string($t) && $t !== '') {
        accounts_db()->prepare('DELETE FROM sessions WHERE token_hash = ?')->execute([token_hash($t)]);
    }
    session_cookie($cfg, '', 1);
}

function delete_user_sessions(int $userId): void {
    accounts_db()->prepare('DELETE FROM sessions WHERE user_id = ?')->execute([$userId]);
}

/** クッキーのセッションの利用者(無効・期限切れ・停止中なら null) */
function current_user(): ?array {
    static $done = false;
    static $user = null;
    if ($done) return $user;
    $done = true;
    $t = $_COOKIE[RF_SESSION_COOKIE] ?? null;
    if (!is_string($t) || $t === '' || strlen($t) > 200) return null;
    $st = accounts_db()->prepare('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
                                  WHERE s.token_hash = ? AND s.expires > ? AND u.disabled = 0');
    $st->execute([token_hash($t), now_ms()]);
    $u = $st->fetch(PDO::FETCH_ASSOC);
    $user = $u === false ? null : $u;
    return $user;
}

function require_login(): array {
    $u = current_user();
    if ($u === null) fail('login required', 401);
    return $u;
}

function require_admin(): array {
    $u = require_login();
    if ($u['role'] !== 'admin') fail('forbidden', 403);
    return $u;
}

// ---- チャレンジ ----

/** チャレンジを作る([id, challenge(base64url)]) */
function create_challenge(string $purpose, ?int $userId): array {
    accounts_cleanup();
    $id = random_token(16);
    $challenge = random_token(32);
    accounts_db()->prepare('INSERT INTO challenges (id, challenge, purpose, user_id, expires) VALUES (?, ?, ?, ?, ?)')
                 ->execute([$id, $challenge, $purpose, $userId, now_ms() + RF_CHALLENGE_TTL]);
    return [$id, $challenge];
}

/**
 * チャレンジを取り出して必ず消す(1回限り)。
 * 目的違い・期限切れ・存在しなければ null。
 */
function take_challenge($id, string $purpose): ?array {
    if (!is_string($id) || $id === '' || strlen($id) > 100) return null;
    $db = accounts_db();
    $st = $db->prepare('SELECT * FROM challenges WHERE id = ?');
    $st->execute([$id]);
    $row = $st->fetch(PDO::FETCH_ASSOC);
    $db->prepare('DELETE FROM challenges WHERE id = ?')->execute([$id]);
    if ($row === false) return null;
    if ($row['purpose'] !== $purpose || (int) $row['expires'] <= now_ms()) return null;
    return $row;
}

// ---- イベント索引 ----

function index_event(string $code, int $ownerId, string $name, int $created): void {
    accounts_db()->prepare('INSERT OR REPLACE INTO events (code, owner_id, name, created) VALUES (?, ?, ?, ?)')
                 ->execute([$code, $ownerId, $name, $created]);
}

function unindex_event(string $code): void {
    accounts_db()->prepare('DELETE FROM events WHERE code = ?')->execute([$code]);
}

/** イベントの所有者(索引 → イベント DB の meta.owner の順に見る。無ければ null) */
function event_owner_id(string $code, PDO $evdb): ?int {
    $st = accounts_db()->prepare('SELECT owner_id FROM events WHERE code = ?');
    $st->execute([$code]);
    $o = $st->fetchColumn();
    if ($o !== false) return (int) $o;
    $m = meta_get($evdb, 'owner');
    return $m === null ? null : (int) $m;
}

/** 所有者か admin でなければ 403 */
function require_event_owner(array $user, string $code, PDO $evdb): void {
    if ($user['role'] === 'admin') return;
    if (event_owner_id($code, $evdb) !== (int) $user['id']) fail('forbidden', 403);
}
