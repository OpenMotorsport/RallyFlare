<?php
/**
 * admin.php — 管理者の操作(docs/auth.md 4.2。admin のセッションが必要)
 *
 * GET                  → {ok, users:[{id,email,role,disabled,credentials,invitePending,events,created}]}
 * POST ?a=invite       {email, reset?} → {ok, link, mailed, user}
 * POST ?a=disable      {id, disabled}  → {ok}
 */

require __DIR__ . '/_lib.php';

$a = (string) ($_GET['a'] ?? '');
$method = $_SERVER['REQUEST_METHOD'];

if ($method === 'GET' && $a === '') {
    require_config();
    require_admin();
    $now = now_ms();
    $st = accounts_db()->prepare('SELECT u.id, u.email, u.role, u.disabled, u.created,
            (SELECT COUNT(*) FROM credentials c WHERE c.user_id = u.id) AS creds,
            (SELECT COUNT(*) FROM invites i WHERE i.user_id = u.id AND i.used IS NULL AND i.expires > ?) AS invites,
            (SELECT COUNT(*) FROM events e WHERE e.owner_id = u.id) AS events
        FROM users u ORDER BY u.id');
    $st->execute([$now]);
    json_out(['ok' => true, 'users' => array_map(function (array $r) {
        return [
            'id' => (int) $r['id'],
            'email' => (string) $r['email'],
            'role' => (string) $r['role'],
            'disabled' => (int) $r['disabled'] !== 0,
            'credentials' => (int) $r['creds'],
            'invitePending' => (int) $r['invites'] > 0,
            'events' => (int) $r['events'],
            'created' => (int) $r['created'],
        ];
    }, $st->fetchAll(PDO::FETCH_ASSOC))]);
}

if ($a !== '' && $a !== 'invite' && $a !== 'disable') fail('unknown action');
if ($method !== 'POST') fail('method not allowed', 405);
if ($a === '') fail('unknown action'); // POST で a なし
$cfg = require_config_post();
$me = require_admin();
$body = read_json_body();
$db = accounts_db();

if ($a === 'invite') {
    $email = normalize_email($body['email'] ?? null);
    if ($email === null) fail('invalid email');
    $u = find_user_by_email($email);
    if ($u === null) {
        $u = create_user($email, is_admin_email($cfg, $email) ? 'admin' : 'organizer');
    }
    $uid = (int) $u['id'];
    if (!empty($body['reset'])) {
        // 自分自身を初期化すると管理者が締め出される(account.html で端末を追加・削除する)
        if ($uid === (int) $me['id']) fail('cannot reset yourself');
        // パスキーを初期化して再招待(端末を失くした場合)
        $db->prepare('DELETE FROM credentials WHERE user_id = ?')->execute([$uid]);
        delete_user_sessions($uid);
    }
    $token = issue_invite($uid);
    $link = invite_link($cfg, $token);
    $mailed = send_invite_mail($cfg, $email, $link);
    json_out(['ok' => true, 'link' => $link, 'mailed' => $mailed, 'user' => user_public($u)]);
}

// disable
$id = $body['id'] ?? null;
if (!is_int($id) && !(is_string($id) && ctype_digit($id))) fail('user not found', 404);
$id = (int) $id;
$disabled = $body['disabled'] ?? null;
if (!is_bool($disabled)) fail('disabled required');
if ($id === (int) $me['id']) fail('cannot disable yourself');
if (find_user_by_id($id) === null) fail('user not found', 404);
$db->prepare('UPDATE users SET disabled = ? WHERE id = ?')->execute([$disabled ? 1 : 0, $id]);
if ($disabled) {
    delete_user_sessions($id);
    delete_user_invites($id); // 停止中に招待リンクでパスキーを登録させない
}
json_out(['ok' => true]);
