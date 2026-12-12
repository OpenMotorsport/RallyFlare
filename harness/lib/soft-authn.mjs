// harness/lib/soft-authn.mjs — node:crypto だけで作るソフトウェア認証器(パスキーの代役。docs/auth.md 4.1・6章)
//
// ES256(P-256)の鍵対を持ち、ブラウザの navigator.credentials.create/get が返すものと同じ形の
// credential を docs/auth.md の JSON 形式(バイナリは base64url・パディングなし)で組み立てる。
//   register(): {id, clientDataJSON, authenticatorData, publicKey(SPKI DER), publicKeyAlgorithm:-7}
//   login():    {id, clientDataJSON, authenticatorData, signature(DER), userHandle?}
// 鍵は toJSON() / SoftAuthenticator.fromJSON() で書き出し・読み込みできる(tools/replay.mjs が使い回す)。
//
// 異常系テスト用に、各呼び出しの第2引数で故意に壊せる:
//   { type, origin, challenge, rpId(rpIdHash の元), flags(数値で上書き), signCount(数値で上書き),
//     tamperSignature:true(署名を1ビット反転), credentialId(id 欄だけ差し替え) }
import crypto from 'node:crypto';

export const FLAG_UP = 0x01;
export const FLAG_UV = 0x04;
export const FLAG_AT = 0x40;

export function b64u(buf) {
  return Buffer.from(buf).toString('base64url');
}
export function fromB64u(s) {
  return Buffer.from(String(s), 'base64url');
}
function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest();
}

/** COSE_Key(EC2 / P-256 / ES256)の CBOR。{1:2, 3:-7, -1:1, -2:x, -3:y} */
function coseEc2(x, y) {
  return Buffer.concat([
    Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]), x,
    Buffer.from([0x22, 0x58, 0x20]), y,
  ]);
}

export class SoftAuthenticator {
  /** @param {{privateKey:string, credentialId:string, signCount?:number, userHandle?:string|null, aaguid?:string}} st */
  constructor(st) {
    this.privateKey = crypto.createPrivateKey({ key: fromB64u(st.privateKey), format: 'der', type: 'pkcs8' });
    this.credentialId = st.credentialId;
    this.signCount = st.signCount || 0;
    this.userHandle = st.userHandle ?? null;
    this.aaguid = st.aaguid || b64u(Buffer.alloc(16));
  }

  /** 新しい鍵対と credentialId(16 バイト乱数)を作る */
  static create() {
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    return new SoftAuthenticator({
      privateKey: b64u(privateKey.export({ type: 'pkcs8', format: 'der' })),
      credentialId: b64u(crypto.randomBytes(16)),
    });
  }

  static fromJSON(obj) {
    return new SoftAuthenticator(obj);
  }

  toJSON() {
    return {
      privateKey: b64u(this.privateKey.export({ type: 'pkcs8', format: 'der' })),
      credentialId: this.credentialId,
      signCount: this.signCount,
      userHandle: this.userHandle,
      aaguid: this.aaguid,
    };
  }

  get publicKey() {
    return crypto.createPublicKey(this.privateKey);
  }

  /** SPKI DER(getPublicKey() と同じもの) */
  spki() {
    return this.publicKey.export({ type: 'spki', format: 'der' });
  }

  _clientData(type, challenge, origin) {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }), 'utf8');
  }

  _authData(rpId, flags, signCount, attested) {
    const head = Buffer.alloc(37);
    sha256(Buffer.from(rpId, 'utf8')).copy(head, 0);
    head[32] = flags;
    head.writeUInt32BE(signCount >>> 0, 33);
    return attested ? Buffer.concat([head, attested]) : head;
  }

  /**
   * 登録(navigator.credentials.create の代わり)。
   * @param {{challenge:string, rpId:string, origin:string, userHandle?:string}} p  challenge は base64url
   */
  register(p, bad = {}) {
    if (p.userHandle !== undefined) this.userHandle = p.userHandle;
    this.signCount += 1;
    const signCount = bad.signCount ?? this.signCount;
    const flags = bad.flags ?? (FLAG_UP | FLAG_UV | FLAG_AT);
    const jwk = this.publicKey.export({ format: 'jwk' });
    const credId = fromB64u(this.credentialId);
    const lenBuf = Buffer.alloc(2);
    lenBuf.writeUInt16BE(credId.length);
    const attested = Buffer.concat([fromB64u(this.aaguid), lenBuf, credId, coseEc2(fromB64u(jwk.x), fromB64u(jwk.y))]);
    const cd = this._clientData(bad.type ?? 'webauthn.create', bad.challenge ?? p.challenge, bad.origin ?? p.origin);
    const ad = this._authData(bad.rpId ?? p.rpId, flags, signCount, attested);
    return {
      id: bad.credentialId ?? this.credentialId,
      clientDataJSON: b64u(cd),
      authenticatorData: b64u(ad),
      publicKey: b64u(this.spki()),
      publicKeyAlgorithm: -7,
    };
  }

  /**
   * ログイン(navigator.credentials.get の代わり)。
   * @param {{challenge:string, rpId:string, origin:string}} p  challenge は base64url
   */
  login(p, bad = {}) {
    this.signCount += 1;
    const signCount = bad.signCount ?? this.signCount;
    const flags = bad.flags ?? (FLAG_UP | FLAG_UV);
    const cd = this._clientData(bad.type ?? 'webauthn.get', bad.challenge ?? p.challenge, bad.origin ?? p.origin);
    const ad = this._authData(bad.rpId ?? p.rpId, flags, signCount, null);
    const sig = crypto.sign('sha256', Buffer.concat([ad, sha256(cd)]), this.privateKey); // EC は DER 形式
    if (bad.tamperSignature) sig[sig.length - 1] ^= 0x01;
    const out = {
      id: bad.credentialId ?? this.credentialId,
      clientDataJSON: b64u(cd),
      authenticatorData: b64u(ad),
      signature: b64u(sig),
    };
    if (this.userHandle) out.userHandle = this.userHandle;
    return out;
  }
}

/** authenticatorData を読む(自己検査・テスト用)。attested credential data があれば credentialId と COSE 公開鍵も返す */
export function parseAuthData(b64) {
  const ad = fromB64u(b64);
  const res = {
    rpIdHash: ad.subarray(0, 32),
    flags: ad[32],
    signCount: ad.readUInt32BE(33),
  };
  if (res.flags & FLAG_AT) {
    res.aaguid = ad.subarray(37, 53);
    const n = ad.readUInt16BE(53);
    res.credentialId = ad.subarray(55, 55 + n);
    res.cose = ad.subarray(55 + n);
  }
  return res;
}
