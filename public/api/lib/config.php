<?php
/**
 * lib/config.php — 設定ファイル data/config.php の読み込み(docs/auth.md 2章)。
 *
 * base_url から origin(scheme://host[:port])・rpId(host)・基底パスを導く。
 * 設定が無い・不足のときは config() が null を返し、require_config() は 503。
 */
declare(strict_types=1);

/** 設定を読む(無い・base_url か admin_emails が無ければ null) */
function config(): ?array {
    static $loaded = false;
    static $cfg = null;
    if ($loaded) return $cfg;
    $loaded = true;
    $path = data_dir() . '/config.php';
    if (!is_file($path)) return null;
    $c = include $path;
    if (!is_array($c)) return null;
    $base = $c['base_url'] ?? null;
    if (!is_string($base) || $base === '' || !is_array($c['admin_emails'] ?? null)) return null;
    $u = parse_url($base);
    if (!is_array($u) || !isset($u['scheme'], $u['host'])) return null;
    $scheme = strtolower($u['scheme']);
    $host = strtolower($u['host']);
    $bpath = isset($u['path']) && $u['path'] !== '' ? $u['path'] : '/';
    if (substr($bpath, -1) !== '/') $bpath .= '/';
    $c['origin'] = $scheme . '://' . $host . (isset($u['port']) ? ':' . $u['port'] : '');
    $c['rp_id'] = $host;
    $c['base_path'] = $bpath;
    $c['secure'] = $scheme === 'https';
    $c['admin_emails'] = array_values(array_map(function ($e) {
        return strtolower(trim((string) $e));
    }, $c['admin_emails']));
    if (!isset($c['mail_mode']) || !is_string($c['mail_mode'])) $c['mail_mode'] = 'mail';
    if (!isset($c['mail_from']) || !is_string($c['mail_from'])) $c['mail_from'] = '';
    $cfg = $c;
    return $cfg;
}

/** 設定必須の操作の入口(未設定なら 503) */
function require_config(): array {
    $c = config();
    if ($c === null) fail('not configured', 503);
    return $c;
}

/** POST の Origin 検査(ヘッダがあり、設定の origin と一致しなければ 403) */
function check_origin(array $cfg): void {
    $o = $_SERVER['HTTP_ORIGIN'] ?? null;
    if ($o === null) return;
    if (!is_string($o) || strtolower($o) !== $cfg['origin']) fail('bad origin', 403);
}

/** 状態を変える操作(auth / admin / entries / event の POST)の共通前処理 */
function require_config_post(): array {
    $cfg = require_config();
    check_origin($cfg);
    return $cfg;
}

/** 管理者にできるメールアドレスか */
function is_admin_email(array $cfg, string $email): bool {
    return in_array(strtolower($email), $cfg['admin_emails'], true);
}
