<?php
/**
 * lib/mail.php — 招待メール(docs/auth.md 4.2)。
 *
 * mail_mode 'mail' = mb_send_mail で送る(差出人 mail_from、エンベロープも -f)
 * mail_mode 'log'  = 送らずに data/mail.log へ1通1行の JSON で追記する(開発・テスト)
 */
declare(strict_types=1);

/** メールを送る(log モードは追記)。成功なら true */
function send_mail(array $cfg, string $to, string $subject, string $body): bool {
    if ($cfg['mail_mode'] === 'log') {
        $line = json_encode(['t' => now_ms(), 'to' => $to, 'subject' => $subject, 'body' => $body],
                            JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n";
        return @file_put_contents(data_dir() . '/mail.log', $line, FILE_APPEND | LOCK_EX) !== false;
    }
    $from = $cfg['mail_from'];
    // ヘッダインジェクション対策(改行を含む差出人・宛先は送らない)
    if (preg_match('/[\r\n]/', $from . $to)) return false;
    mb_language('uni');
    mb_internal_encoding('UTF-8');
    $headers = $from !== '' ? 'From: ' . $from : '';
    $params = $from !== '' ? '-f' . $from : '';
    return @mb_send_mail($to, $subject, $body, $headers, $params);
}

/** 招待メール(件名「【RallyFlare】主催者アカウントの登録」、本文にリンクと有効期限) */
function send_invite_mail(array $cfg, string $to, string $link): bool {
    $exp = new DateTime('@' . intdiv(now_ms() + RF_INVITE_TTL, 1000));
    $exp->setTimezone(new DateTimeZone('Asia/Tokyo'));
    $body = "RallyFlare の主催者アカウントに招待されました。\n"
          . "次のリンクを開いて、この端末にパスキーを登録してください。\n\n"
          . $link . "\n\n"
          . '有効期限: ' . $exp->format('Y-m-d H:i') . "(日本時間。24時間・1回限り)\n\n"
          . "心当たりが無い場合は、このメールを破棄してください。\n";
    return send_mail($cfg, $to, '【RallyFlare】主催者アカウントの登録', $body);
}
