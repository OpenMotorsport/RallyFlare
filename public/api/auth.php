<?php
/**
 * auth.php — アカウントとパスキー(docs/auth.md 4.1)
 *
 * 操作はクエリ ?a=<name>。
 *   GET  ?a=me                → {ok, configured, bootstrap, user|null}(未設定でも 200)
 *   POST ?a=bootstrap         {email}            → 常に {ok:true}
 *   POST ?a=invite-info       {token}            → {ok, email, role}
 *   POST ?a=register-options  {token} かログイン中 → {ok, challengeId, publicKey}
 *   POST ?a=register-finish   {challengeId, token?, label?, credential} → {ok, user}
 *   POST ?a=login-options     {}                 → {ok, challengeId, publicKey}
 *   POST ?a=login-finish      {challengeId, credential} → {ok, user}
 *   POST ?a=logout            {}                 → {ok}
 *   GET  ?a=credentials       ログイン中         → {ok, credentials:[{id,label,created,lastUsed}]}
 *   POST ?a=credential-delete {id} ログイン中    → {ok}
 */

require __DIR__ . '/_lib.php';

$a = (string) ($_GET['a'] ?? '');
$method = $_SERVER['REQUEST_METHOD'];

// ---- me(この操作だけ未設定でも 503 にしない) ----
if ($a === 'me') {
    if ($method !== 'GET') fail('method not allowed', 405);
    $u = current_user();
    json_out([
        'ok' => true,
        'configured' => config() !== null,
        'bootstrap' => is_bootstrap(),
        'user' => $u === null ? null : user_public($u),
    ]);
}

$getOps = ['credentials'];
$postOps = ['bootstrap', 'invite-info', 'register-options', 'register-finish',
            'login-options', 'login-finish', 'logout', 'credential-delete'];
if (!in_array($a, $getOps, true) && !in_array($a, $postOps, true)) fail('unknown action');

if (in_array($a, $getOps, true)) {
    if ($method !== 'GET') fail('method not allowed', 405);
    $cfg = require_config();
    $body = [];
} else {
    if ($method !== 'POST') fail('method not allowed', 405);
    $cfg = require_config_post();
    $body = read_json_body();
}

/** 登録・ログインの publicKey に付ける共通の待ち時間 */
const RF_WA_TIMEOUT = 300000;

switch ($a) {

case 'bootstrap':
    if (rate_hit('bootstrap:' . client_ip(), 15 * 60 * 1000, 5)) fail('too many requests', 429);
    $email = normalize_email($body['email'] ?? null);
    if ($email !== null && is_bootstrap() && is_admin_email($cfg, $email)) {
        $u = find_user_by_email($email);
        if ($u === null) {
            $u = create_user($email, 'admin');
        } elseif ($u['role'] !== 'admin') {
            accounts_db()->prepare("UPDATE users SET role = 'admin' WHERE id = ?")->execute([(int) $u['id']]);
        }
        // 宛先ごとに 1通 / 10分。既存の未使用の招待は消さない(第三者が届いたリンクを無効にできないように)
        if (!rate_hit('bootstrap-mail:' . $email, 10 * 60 * 1000, 1)) {
            $token = issue_invite((int) $u['id'], false);
            send_invite_mail($cfg, $email, invite_link($cfg, $token));
        }
    }
    // アドレスの当否を漏らさない
    json_out(['ok' => true]);

case 'invite-info':
    $u = find_invite_user($body['token'] ?? null);
    if ($u === null) fail('invalid invite', 404);
    json_out(['ok' => true, 'email' => (string) $u['email'], 'role' => (string) $u['role']]);

case 'register-options':
    $token = $body['token'] ?? null;
    if (is_string($token) && $token !== '') {
        $u = find_invite_user($token);
        if ($u === null) fail('invalid invite', 404);
    } else {
        $u = require_login(); // 端末の追加
    }
    $uid = (int) $u['id'];
    [$cid, $challenge] = create_challenge('register', $uid);
    $st = accounts_db()->prepare('SELECT cred_id FROM credentials WHERE user_id = ? ORDER BY id');
    $st->execute([$uid]);
    $exclude = array_map(function ($c) {
        return ['type' => 'public-key', 'id' => (string) $c];
    }, $st->fetchAll(PDO::FETCH_COLUMN));
    json_out([
        'ok' => true,
        'challengeId' => $cid,
        'publicKey' => [
            'rp' => ['id' => $cfg['rp_id'], 'name' => 'RallyFlare'],
            'user' => ['id' => b64url_encode((string) $uid), 'name' => $u['email'], 'displayName' => $u['email']],
            'challenge' => $challenge,
            'pubKeyCredParams' => [['type' => 'public-key', 'alg' => -7], ['type' => 'public-key', 'alg' => -257]],
            'authenticatorSelection' => ['residentKey' => 'required', 'userVerification' => 'required'],
            'excludeCredentials' => $exclude,
            'attestation' => 'none',
            'timeout' => RF_WA_TIMEOUT,
        ],
    ]);

case 'register-finish':
    // チャレンジは成功・失敗にかかわらずここで消える
    $ch = take_challenge($body['challengeId'] ?? null, 'register');
    if ($ch === null || $ch['user_id'] === null) fail('registration failed');
    $uid = (int) $ch['user_id'];
    $token = $body['token'] ?? null;
    if (is_string($token) && $token !== '') {
        $u = find_invite_user($token);
        if ($u === null) fail('invalid invite', 404);
        if ((int) $u['id'] !== $uid) fail('registration failed');
    } else {
        $u = require_login();
        if ((int) $u['id'] !== $uid) fail('registration failed');
        $token = null;
    }
    $v = wa_verify_register($body['credential'] ?? null, (string) $ch['challenge'], $cfg);
    if ($v === null) fail('registration failed');
    $label = $body['label'] ?? '';
    $label = is_string($label) ? mb_substr(trim($label), 0, 60) : '';
    $db = accounts_db();
    $st = $db->prepare('SELECT 1 FROM credentials WHERE cred_id = ?');
    $st->execute([$v['cred_id']]);
    if ($st->fetchColumn() !== false) fail('registration failed');
    $now = now_ms();
    $db->beginTransaction();
    $db->prepare('INSERT INTO credentials (user_id, cred_id, pubkey, alg, sign_count, label, created, last_used)
                  VALUES (?, ?, ?, ?, ?, ?, ?, NULL)')
       ->execute([$uid, $v['cred_id'], $v['pubkey'], $v['alg'], $v['sign_count'], $label, $now]);
    if ($token !== null) mark_invite_used($token);
    $db->commit();
    issue_session($cfg, $uid);
    json_out(['ok' => true, 'user' => user_public(find_user_by_id($uid))]);

case 'login-options':
    if (rate_hit('login:' . client_ip(), 5 * 60 * 1000, 30)) fail('too many requests', 429);
    [$cid, $challenge] = create_challenge('login', null);
    json_out([
        'ok' => true,
        'challengeId' => $cid,
        'publicKey' => [
            'challenge' => $challenge,
            'rpId' => $cfg['rp_id'],
            'userVerification' => 'required',
            'timeout' => RF_WA_TIMEOUT,
        ],
    ]);

case 'login-finish':
    // チャレンジは成功・失敗にかかわらずここで消える。失敗の理由は返さない
    $ch = take_challenge($body['challengeId'] ?? null, 'login');
    $cred = $body['credential'] ?? null;
    if ($ch === null || !is_array($cred)) fail('login failed', 401);
    $rawId = b64url_decode($cred['id'] ?? null);
    if ($rawId === null || $rawId === '') fail('login failed', 401);
    $db = accounts_db();
    $st = $db->prepare('SELECT * FROM credentials WHERE cred_id = ?');
    $st->execute([b64url_encode($rawId)]);
    $row = $st->fetch(PDO::FETCH_ASSOC);
    if ($row === false) fail('login failed', 401);
    $u = find_user_by_id((int) $row['user_id']);
    if ($u === null || (int) $u['disabled'] !== 0) fail('login failed', 401);
    if (isset($cred['userHandle']) && $cred['userHandle'] !== null && $cred['userHandle'] !== '') {
        $uh = b64url_decode($cred['userHandle']);
        if ($uh === null || !hash_equals((string) $u['id'], $uh)) fail('login failed', 401);
    }
    $count = wa_verify_login($cred, (string) $ch['challenge'], $row, $cfg);
    if ($count === null) fail('login failed', 401);
    $stored = (int) $row['sign_count'];
    if ($stored > 0 && $count > 0 && $count <= $stored) fail('login failed', 401);
    $db->prepare('UPDATE credentials SET sign_count = ?, last_used = ? WHERE id = ?')
       ->execute([max($stored, $count), now_ms(), (int) $row['id']]);
    issue_session($cfg, (int) $u['id']);
    json_out(['ok' => true, 'user' => user_public($u)]);

case 'logout':
    end_session($cfg);
    json_out(['ok' => true]);

case 'credentials':
    $u = require_login();
    $st = accounts_db()->prepare('SELECT id, label, created, last_used FROM credentials WHERE user_id = ? ORDER BY id');
    $st->execute([(int) $u['id']]);
    json_out(['ok' => true, 'credentials' => array_map(function (array $r) {
        return [
            'id' => (int) $r['id'],
            'label' => (string) ($r['label'] ?? ''),
            'created' => (int) $r['created'],
            'lastUsed' => $r['last_used'] === null ? null : (int) $r['last_used'],
        ];
    }, $st->fetchAll(PDO::FETCH_ASSOC))]);

case 'credential-delete':
    $u = require_login();
    $id = $body['id'] ?? null;
    if (!is_int($id) && !(is_string($id) && ctype_digit($id))) fail('credential not found', 404);
    $db = accounts_db();
    $st = $db->prepare('SELECT id FROM credentials WHERE id = ? AND user_id = ?');
    $st->execute([(int) $id, (int) $u['id']]);
    if ($st->fetchColumn() === false) fail('credential not found', 404);
    $st = $db->prepare('SELECT COUNT(*) FROM credentials WHERE user_id = ?');
    $st->execute([(int) $u['id']]);
    if ((int) $st->fetchColumn() <= 1) fail('last credential');
    $db->prepare('DELETE FROM credentials WHERE id = ? AND user_id = ?')->execute([(int) $id, (int) $u['id']]);
    // 失くした端末のログインも切る: セッションはパスキーと結び付いていないので、
    // この操作をした端末以外の本人のセッションを全部消し、この端末には新しいセッションを出し直す
    delete_user_sessions((int) $u['id']);
    issue_session($cfg, (int) $u['id']);
    json_out(['ok' => true]);
}

fail('unknown action');
