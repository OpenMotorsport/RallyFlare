// webauthn-util.js — パスキー(WebAuthn)まわりの純ロジック
//
// 契約は docs/auth.md 4.1。サーバーとの受け渡しはバイナリを base64url(パディングなし)の文字列で行い、
// navigator.credentials.create/get には ArrayBuffer で渡す。その相互変換だけをここに置く。
// DOM・navigator には触れない(呼び出しは HTML 側)。classic script と CommonJS の両対応。

const RallyWebAuthn = (function () {
  "use strict";

  const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const LOOKUP = {};
  for (let i = 0; i < ALPHABET.length; i++) LOOKUP[ALPHABET[i]] = i;

  const MSG = {
    unsupported: "このブラウザはパスキーに対応していません。最新の Chrome・Safari・Edge・Firefox でお試しください。",
    oldBrowser: "このブラウザではパスキーの登録に必要な機能が足りません。ブラウザ(OS)を最新版に更新してからお試しください。",
    noPublicKey: "この端末のパスキーの鍵の種類に対応していません。別の端末かブラウザでお試しください。",
    badCredential: "パスキーの応答を読み取れませんでした。もう一度お試しください。",
  };

  // ArrayBuffer / TypedArray / DataView → Uint8Array
  function toBytes(buf) {
    if (buf instanceof Uint8Array) return buf;
    if (buf instanceof ArrayBuffer) return new Uint8Array(buf);
    if (buf && ArrayBuffer.isView(buf)) return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    throw new TypeError("バイナリではありません");
  }

  function encode(buf) {
    const b = toBytes(buf);
    let out = "";
    let i = 0;
    for (; i + 2 < b.length; i += 3) {
      const n = (b[i] << 16) | (b[i + 1] << 8) | b[i + 2];
      out += ALPHABET[(n >> 18) & 63] + ALPHABET[(n >> 12) & 63] + ALPHABET[(n >> 6) & 63] + ALPHABET[n & 63];
    }
    const rest = b.length - i;
    if (rest === 1) {
      const n = b[i] << 16;
      out += ALPHABET[(n >> 18) & 63] + ALPHABET[(n >> 12) & 63];
    } else if (rest === 2) {
      const n = (b[i] << 16) | (b[i + 1] << 8);
      out += ALPHABET[(n >> 18) & 63] + ALPHABET[(n >> 12) & 63] + ALPHABET[(n >> 6) & 63];
    }
    return out;
  }

  // base64url → Uint8Array。標準 base64(+ / =)も受け付ける。不正な文字は例外。
  function decode(str) {
    const s = String(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    if (s.length % 4 === 1) throw new Error("base64url の長さが不正です");
    const out = new Uint8Array(Math.floor(s.length * 3 / 4));
    let o = 0, acc = 0, bits = 0;
    for (let i = 0; i < s.length; i++) {
      const v = LOOKUP[s[i]];
      if (v === undefined) throw new Error("base64url に使えない文字があります");
      acc = (acc << 6) | v;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out[o++] = (acc >> bits) & 255;
      }
    }
    return out;
  }

  // base64url → ArrayBuffer(WebAuthn API に渡す形)
  function toBuffer(str) {
    const b = decode(str);
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  }

  // register-options の publicKey → navigator.credentials.create({publicKey}) 用
  function creationOptions(pk) {
    const o = Object.assign({}, pk);
    o.challenge = toBuffer(pk.challenge);
    o.user = Object.assign({}, pk.user, { id: toBuffer(pk.user.id) });
    if (Array.isArray(pk.excludeCredentials)) {
      o.excludeCredentials = pk.excludeCredentials.map(function (c) {
        return Object.assign({}, c, { id: toBuffer(c.id) });
      });
    }
    return o;
  }

  // login-options の publicKey → navigator.credentials.get({publicKey}) 用
  function requestOptions(pk) {
    const o = Object.assign({}, pk);
    o.challenge = toBuffer(pk.challenge);
    if (Array.isArray(pk.allowCredentials)) {
      o.allowCredentials = pk.allowCredentials.map(function (c) {
        return Object.assign({}, c, { id: toBuffer(c.id) });
      });
    }
    return o;
  }

  function credId(cred) {
    if (cred.rawId) return encode(cred.rawId);
    if (typeof cred.id === "string" && cred.id) return cred.id;
    throw new Error(MSG.badCredential);
  }

  // navigator.credentials.create の戻り → register-finish の credential
  // (attestationObject は送らない。サーバーは CBOR を読まない)
  function registrationCredential(cred) {
    const r = cred && cred.response;
    if (!r || !r.clientDataJSON) throw new Error(MSG.badCredential);
    if (typeof r.getAuthenticatorData !== "function" ||
        typeof r.getPublicKey !== "function" ||
        typeof r.getPublicKeyAlgorithm !== "function") {
      throw new Error(MSG.oldBrowser);
    }
    const pub = r.getPublicKey();
    if (!pub) throw new Error(MSG.noPublicKey);
    return {
      id: credId(cred),
      clientDataJSON: encode(r.clientDataJSON),
      authenticatorData: encode(r.getAuthenticatorData()),
      publicKey: encode(pub),
      publicKeyAlgorithm: r.getPublicKeyAlgorithm(),
    };
  }

  // navigator.credentials.get の戻り → login-finish の credential
  function loginCredential(cred) {
    const r = cred && cred.response;
    if (!r || !r.clientDataJSON || !r.authenticatorData || !r.signature) throw new Error(MSG.badCredential);
    const out = {
      id: credId(cred),
      clientDataJSON: encode(r.clientDataJSON),
      authenticatorData: encode(r.authenticatorData),
      signature: encode(r.signature),
    };
    if (r.userHandle && toBytes(r.userHandle).length > 0) out.userHandle = encode(r.userHandle);
    return out;
  }

  // navigator.credentials.create/get が投げた例外 → 利用者向けの文言
  function describeError(e) {
    const name = e && e.name;
    if (name === "NotAllowedError") return "パスキーの操作が取り消されたか、時間切れになりました。もう一度お試しください。";
    if (name === "InvalidStateError") return "この端末のパスキーはすでに登録されています。";
    if (name === "SecurityError") return "このアドレスではパスキーを使えません(HTTPS か localhost で開いてください)。";
    if (name === "NotSupportedError") return MSG.unsupported;
    if (name === "AbortError") return "パスキーの操作が中断されました。";
    return (e && e.message) || "パスキーの操作に失敗しました。";
  }

  // API のエラーコード(docs/auth.md)→ 利用者向けの文言。知らないコードはそのまま返す。
  const API_ERRORS = {
    "not configured": "サーバーのアカウント設定(data/config.php)がまだありません。",
    "bad origin": "このアドレスからは操作できません(設定の base_url と違う URL で開いています)。",
    "login required": "ログインが必要です。",
    "forbidden": "この操作の権限がありません。",
    "too many requests": "操作の回数が多すぎます。しばらく待ってからお試しください。",
    "invalid invite": "招待リンクが無効です(期限切れ・使用済み、または新しい招待が出ています)。管理者に再発行を依頼してください。",
    "login failed": "ログインできませんでした。登録済みのパスキーを選んでください。",
    "last credential": "最後の1つのパスキーは削除できません。先に別の端末を追加してください。",
    "registration failed": "パスキーを登録できませんでした。もう一度お試しください(同じパスキーが登録済みの場合もあります)。",
    "credential not found": "そのパスキーは見つかりません(一覧を読み直してください)。",
    "invalid email": "メールアドレスの形式が正しくありません。",
    "user not found": "その利用者は見つかりません(一覧を読み直してください)。",
    "cannot disable yourself": "自分自身は停止できません。",
    "cannot reset yourself": "自分自身のパスキーはここでは初期化できません(パスキーの管理画面で端末を追加・削除してください)。",
    "event not found": "イベントが見つかりません。",
  };
  function apiErrorText(code) {
    return API_ERRORS[code] || code || "通信に失敗しました";
  }

  return {
    MSG: MSG,
    encode: encode,
    decode: decode,
    toBuffer: toBuffer,
    creationOptions: creationOptions,
    requestOptions: requestOptions,
    registrationCredential: registrationCredential,
    loginCredential: loginCredential,
    describeError: describeError,
    apiErrorText: apiErrorText,
  };
})();

// Node(テストハーネス)からも使えるように
if (typeof module !== "undefined" && module.exports) module.exports = RallyWebAuthn;
