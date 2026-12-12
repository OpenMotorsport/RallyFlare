<?php
/**
 * lib/webauthn.php — パスキー(WebAuthn)の検証(docs/auth.md 4.1「サーバーの検証」)。
 *
 * CBOR は読まない。登録時の公開鍵は画面が getPublicKey() で取り出した SPKI DER を受け取る。
 * 検証関数は成功で値を返し、失敗は null / false を返す(理由は呼び出し側で細かく返さない)。
 */
declare(strict_types=1);

const WA_FLAG_UP = 0x01;
const WA_FLAG_UV = 0x04;
const WA_FLAG_AT = 0x40;

/** SPKI DER → PEM */
function wa_spki_pem(string $der): string {
    return "-----BEGIN PUBLIC KEY-----\n" . chunk_split(base64_encode($der), 64, "\n") . "-----END PUBLIC KEY-----\n";
}

/** 公開鍵が読めて alg と種類が合うか(-7 = EC P-256、-257 = RSA 2048bit 以上) */
function wa_check_pubkey(string $der, int $alg): bool {
    $key = @openssl_pkey_get_public(wa_spki_pem($der));
    if ($key === false) return false;
    $d = openssl_pkey_get_details($key);
    if (!is_array($d)) return false;
    if ($alg === -7) {
        return $d['type'] === OPENSSL_KEYTYPE_EC && (($d['ec']['curve_name'] ?? '') === 'prime256v1');
    }
    if ($alg === -257) {
        return $d['type'] === OPENSSL_KEYTYPE_RSA && (int) $d['bits'] >= 2048;
    }
    return false;
}

/** clientDataJSON の type・challenge・origin を確かめる */
function wa_check_client_data(string $cdj, string $type, string $challenge, string $origin): bool {
    $c = json_decode($cdj, true);
    if (!is_array($c)) return false;
    if (($c['type'] ?? null) !== $type) return false;
    if (!is_string($c['challenge'] ?? null) || !hash_equals($challenge, $c['challenge'])) return false;
    if (($c['origin'] ?? null) !== $origin) return false;
    return true;
}

/** authenticatorData の rpIdHash とフラグを確かめる(必要フラグがすべて立っていること) */
function wa_check_auth_data(string $ad, string $rpId, int $needFlags): bool {
    if (strlen($ad) < 37) return false;
    if (!hash_equals(hash('sha256', $rpId, true), substr($ad, 0, 32))) return false;
    $flags = ord($ad[32]);
    return ($flags & $needFlags) === $needFlags;
}

function wa_sign_count(string $ad): int {
    return unpack('N', substr($ad, 33, 4))[1];
}

/**
 * 登録の検証。成功なら ['cred_id' => base64url, 'pubkey' => base64url, 'alg' => int, 'sign_count' => int]
 *
 * @param mixed $cred 受信した credential(id, clientDataJSON, authenticatorData, publicKey, publicKeyAlgorithm)
 */
function wa_verify_register($cred, string $challenge, array $cfg): ?array {
    if (!is_array($cred)) return null;
    $id = b64url_decode($cred['id'] ?? null);
    $cdj = b64url_decode($cred['clientDataJSON'] ?? null);
    $ad = b64url_decode($cred['authenticatorData'] ?? null);
    $pk = b64url_decode($cred['publicKey'] ?? null);
    $alg = $cred['publicKeyAlgorithm'] ?? null;
    if ($id === null || $id === '' || $cdj === null || $ad === null || $pk === null || $pk === '' || !is_int($alg)) return null;

    if (!wa_check_client_data($cdj, 'webauthn.create', $challenge, $cfg['origin'])) return null;
    if (!wa_check_auth_data($ad, $cfg['rp_id'], WA_FLAG_UP | WA_FLAG_UV | WA_FLAG_AT)) return null;

    // attested credential data: aaguid(16) + credentialIdLength(2) + credentialId
    if (strlen($ad) < 37 + 16 + 2) return null;
    $len = unpack('n', substr($ad, 53, 2))[1];
    if ($len === 0 || strlen($ad) < 55 + $len) return null;
    if (!hash_equals(substr($ad, 55, $len), $id)) return null;

    if (!wa_check_pubkey($pk, $alg)) return null;

    return [
        'cred_id' => b64url_encode($id),
        'pubkey' => b64url_encode($pk),
        'alg' => $alg,
        'sign_count' => wa_sign_count($ad),
    ];
}

/**
 * ログインの検証(署名まで)。成功なら受信した signCount、失敗は null。
 * signCount の巻き戻り・利用者の停止は呼び出し側で確かめる。
 *
 * @param mixed $cred 受信した credential(clientDataJSON, authenticatorData, signature)
 * @param array $row  credentials の行(pubkey, alg)
 */
function wa_verify_login($cred, string $challenge, array $row, array $cfg): ?int {
    if (!is_array($cred)) return null;
    $cdj = b64url_decode($cred['clientDataJSON'] ?? null);
    $ad = b64url_decode($cred['authenticatorData'] ?? null);
    $sig = b64url_decode($cred['signature'] ?? null);
    if ($cdj === null || $ad === null || $sig === null || $sig === '') return null;

    if (!wa_check_client_data($cdj, 'webauthn.get', $challenge, $cfg['origin'])) return null;
    if (!wa_check_auth_data($ad, $cfg['rp_id'], WA_FLAG_UP | WA_FLAG_UV)) return null;

    $der = b64url_decode($row['pubkey']);
    if ($der === null || !wa_check_pubkey($der, (int) $row['alg'])) return null;
    $key = @openssl_pkey_get_public(wa_spki_pem($der));
    if ($key === false) return null;
    $ok = openssl_verify($ad . hash('sha256', $cdj, true), $sig, $key, OPENSSL_ALGO_SHA256);
    if ($ok !== 1) return null;

    return wa_sign_count($ad);
}
