#!/usr/bin/env node
// harness/auth-api.mjs — アカウント・パスキー・参加トークンの API(docs/auth.md)を実サーバーで通す。
//
// 一時データディレクトリ(RALLYFLARE_DATA_DIR)に config.php(mail_mode: log)を置き、
// php -S localhost:<空きポート> -t public を子プロセスで起動して、ソフトウェア認証器(lib/soft-authn.mjs)で
// 招待 → パスキー登録 → ログイン → イベント作成 → エントリー → ingest のトークン照合 → 異常系 → 停止・再招待・削除 を流す。
// 期待値は docs/auth.md の契約だけを根拠にしている(サーバーの実装に合わせて変えない)。
// php が PATH に無ければスキップする(終了コード 0)。
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeReport } from './lib/tap.mjs';
import { SoftAuthenticator, FLAG_UP, FLAG_UV, FLAG_AT } from './lib/soft-authn.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const r = makeReport('auth-api');

const ADMIN = 'admin@example.org';
const ORG1 = 'org1@example.org';
const ORG2 = 'org2@example.org';
const ORG3 = 'org3@example.org';
const ORG4 = 'org4@example.org';
const EVIL = 'http://evil.example.org';

// ---- php が無ければスキップ ----
const phpv = spawnSync('php', ['-v'], { encoding: 'utf8' });
if (phpv.error || phpv.status !== 0) {
  r.note('php を実行できないためスキップ: ' + (phpv.error ? phpv.error.message : (phpv.stderr || '').trim()));
  process.exit(r.done().ok ? 0 : 1);
}

function freePort() {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.once('error', rej);
    s.listen(0, 'localhost', () => { const p = s.address().port; s.close(() => res(p)); });
  });
}
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

const port = await freePort();
const BASE = `http://localhost:${port}/`;
const ORIGIN = `http://localhost:${port}`;
const RPID = 'localhost';
const dataDir = mkdtempSync(join(tmpdir(), 'rallyflare-auth-'));
const mailLog = join(dataDir, 'mail.log');

// ---- HTTP クライアント(Set-Cookie を自前で持ち回る) ----
class Client {
  constructor() { this.jar = new Map(); }
  cookie(name) { return this.jar.get(name); }
  async req(method, path, body, opt = {}) {
    const h = {};
    if (this.jar.size) h.Cookie = [...this.jar].map(([k, v]) => k + '=' + v).join('; ');
    if (method === 'POST') {
      h['Content-Type'] = 'application/json';
      const origin = opt.origin === undefined ? ORIGIN : opt.origin;
      if (origin) h.Origin = origin;
    }
    const res = await fetch(BASE + path, {
      method, headers: h, redirect: 'manual',
      body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
    });
    const setCookie = res.headers.getSetCookie();
    for (const c of setCookie) {
      const [pair, ...attrs] = c.split(';').map((s) => s.trim());
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq), value = pair.slice(eq + 1);
      const maxAge = attrs.find((a) => /^max-age=/i.test(a));
      const expires = attrs.find((a) => /^expires=/i.test(a));
      const gone = value === '' || value === 'deleted' ||
        (maxAge && Number(maxAge.split('=')[1]) <= 0) ||
        (expires && Date.parse(expires.slice(8)) < Date.now());
      if (gone) this.jar.delete(name); else this.jar.set(name, value);
    }
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* JSON でない応答 */ }
    return { status: res.status, json, text, setCookie };
  }
  get(path) { return this.req('GET', path); }
  post(path, body, opt) { return this.req('POST', path, body, opt); }
}

function show(res) { return `${res.status} ${res.text.slice(0, 300)}`; }
function isOk(res, msg) {
  return r.ok(res.status === 200 && res.json && res.json.ok === true, `${msg} — got ${show(res)}`);
}
function mustOk(res, msg) {
  if (!isOk(res, msg)) throw new Error('中断: ' + msg);
  return res.json;
}
function isErr(res, status, error, msg) {
  return r.ok(res.status === status && res.json && res.json.ok === false && (error === null || res.json.error === error),
    `${msg}: 期待 ${status} ${error ?? ''} — got ${show(res)}`);
}
function mails() {
  if (!existsSync(mailLog)) return [];
  return readFileSync(mailLog, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
}
function inviteToken(link) {
  const m = /account\.html\?invite=([A-Za-z0-9_-]+)$/.exec(link || '');
  return m ? m[1] : null;
}

/** 招待トークン(または ログイン中)でパスキーを登録する */
async function register(client, auth, token, label, bad) {
  const o = await client.post('api/auth.php?a=register-options', token ? { token } : {});
  if (!o.json || !o.json.ok) return o;
  const pk = o.json.publicKey;
  const credential = auth.register({ challenge: pk.challenge, rpId: RPID, origin: ORIGIN, userHandle: pk.user.id }, bad);
  const body = { challengeId: o.json.challengeId, label, credential };
  if (token) body.token = token;
  const fin = await client.post('api/auth.php?a=register-finish', body);
  fin.options = o.json;
  fin.body = body;
  return fin;
}
async function login(client, auth, bad) {
  const o = await client.post('api/auth.php?a=login-options', {});
  if (!o.json || !o.json.ok) return o;
  const credential = auth.login({ challenge: o.json.publicKey.challenge, rpId: RPID, origin: ORIGIN }, bad);
  const fin = await client.post('api/auth.php?a=login-finish', { challengeId: o.json.challengeId, credential });
  fin.options = o.json;
  return fin;
}
function ingest(msg, opt) {
  return new Client().post('api/ingest.php', { v: 1, ...msg }, opt);
}

// ---- サーバー起動 ----
const server = spawn('php', ['-S', `localhost:${port}`, '-t', join(root, 'public')], {
  env: { ...process.env, RALLYFLARE_DATA_DIR: dataDir },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
const keep = (d) => { serverLog = (serverLog + d.toString()).slice(-4000); };
server.stdout.on('data', keep);
server.stderr.on('data', keep);

async function waitServer() {
  for (let i = 0; i < 100; i++) {
    try { await fetch(BASE + 'api/auth.php?a=me'); return true; } catch { await sleep(100); }
  }
  return false;
}

async function main() {
  if (!(await waitServer())) throw new Error('php -S が起動しない');
  const anon = new Client();

  // ---- 1. 未設定(config.php なし) ----
  let res = await anon.get('api/auth.php?a=me');
  r.ok(res.status === 200 && res.json && res.json.ok === true && res.json.configured === false,
    `未設定: me は 200 configured:false — got ${show(res)}`);
  isErr(await anon.post('api/auth.php?a=bootstrap', { email: ADMIN }), 503, 'not configured', '未設定: auth.php POST');
  isErr(await anon.get('api/admin.php'), 503, 'not configured', '未設定: admin.php');
  isErr(await anon.get('api/entries.php?event=ABCDEF'), 503, 'not configured', '未設定: entries.php');
  isErr(await anon.post('api/event.php', { name: 'x' }), 503, 'not configured', '未設定: event.php POST');

  writeFileSync(join(dataDir, 'config.php'), `<?php
return [
    'base_url'     => '${BASE}',
    'admin_emails' => ['${ADMIN}'],
    'mail_from'    => 'no-reply@example.org',
    'mail_mode'    => 'log',
];
`);

  // ---- 2. bootstrap ----
  res = await anon.get('api/auth.php?a=me');
  r.ok(res.json && res.json.ok && res.json.configured === true && res.json.bootstrap === true && res.json.user === null,
    `設定後: me は configured:true bootstrap:true user:null — got ${show(res)}`);
  res = await anon.post('api/auth.php?a=bootstrap', { email: 'someone@example.org' });
  isOk(res, '管理者以外のメールでの bootstrap も {ok:true}');
  r.eq(res.json && Object.keys(res.json), ['ok'], '管理者以外の bootstrap の応答は ok だけ');
  r.eq(mails().length, 0, '管理者以外の bootstrap では mail.log に出ない');
  res = await anon.post('api/auth.php?a=bootstrap', { email: 'Admin@Example.org' });
  isOk(res, '管理者 bootstrap(大文字混じり)');
  let ms = mails();
  if (!r.eq(ms.length, 1, '管理者 bootstrap で mail.log に1通')) throw new Error('中断: 招待メールなし');
  r.eq(ms[0].to, ADMIN, '招待メールの宛先');
  r.eq(ms[0].subject, '【RallyFlare】主催者アカウントの登録', '招待メールの件名');
  r.ok(typeof ms[0].t === 'number', '招待メールの t は数値');
  const linkM = /\S*account\.html\?invite=[A-Za-z0-9_-]+/.exec(ms[0].body || '');
  r.ok(linkM && linkM[0].startsWith(BASE + 'account.html?invite='), `本文の招待リンクが <base_url>account.html?invite= — got ${linkM && linkM[0]}`);
  const adminInvite = inviteToken(linkM && linkM[0]);
  if (!adminInvite) throw new Error('中断: 招待リンクを取り出せない');
  // 第三者が bootstrap を繰り返しても、届いたリンクは無効にならず、同じ宛先へ続けては送らない
  isOk(await anon.post('api/auth.php?a=bootstrap', { email: ADMIN }), '続けての管理者 bootstrap も {ok:true}');
  r.eq(mails().length, 1, '同じ宛先への招待メールは 10 分に 1 通まで');

  res = await anon.post('api/auth.php?a=invite-info', { token: adminInvite });
  r.ok(res.json && res.json.ok && res.json.email === ADMIN && res.json.role === 'admin', `invite-info — got ${show(res)}`);
  isErr(await anon.post('api/auth.php?a=invite-info', { token: 'x' + adminInvite.slice(1) }), 404, 'invalid invite', '偽の招待');

  // ---- 3. 管理者のパスキー登録 ----
  const adminC = new Client();
  const adminA = SoftAuthenticator.create();
  res = await register(adminC, adminA, adminInvite, 'テスト端末');
  if (res.options) {
    const pk = res.options.publicKey;
    r.ok(typeof res.options.challengeId === 'string' && res.options.challengeId.length > 0, 'register-options: challengeId');
    r.eq(pk.rp, { id: RPID, name: 'RallyFlare' }, 'register-options: rp');
    r.eq([pk.user.name, pk.user.displayName], [ADMIN, ADMIN], 'register-options: user.name/displayName');
    r.ok(/^[A-Za-z0-9_-]+$/.test(pk.user.id), 'register-options: user.id は base64url');
    r.eq(Buffer.from(pk.challenge, 'base64url').length, 32, 'register-options: challenge は 32 バイト');
    r.eq(pk.pubKeyCredParams, [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }], 'register-options: pubKeyCredParams');
    r.eq(pk.authenticatorSelection, { residentKey: 'required', userVerification: 'required' }, 'register-options: authenticatorSelection');
    r.eq([pk.attestation, pk.timeout], ['none', 300000], 'register-options: attestation/timeout');
    r.eq(pk.excludeCredentials, [], 'register-options: 初回は excludeCredentials 空');
  }
  const adminUser = mustOk(res, '管理者 register-finish').user;
  r.ok(adminUser && adminUser.email === ADMIN && adminUser.role === 'admin', `register-finish の user — got ${JSON.stringify(adminUser)}`);
  const sc = (res.setCookie || []).find((c) => c.startsWith('rf_session='));
  r.ok(!!sc, 'register-finish が rf_session を発行');
  if (sc) {
    r.ok(/;\s*HttpOnly/i.test(sc), 'rf_session は HttpOnly');
    r.ok(/;\s*SameSite=Lax/i.test(sc), 'rf_session は SameSite=Lax');
    r.ok(/;\s*Path=\/(;|$)/i.test(sc), 'rf_session の Path は基底パス(/)');
    r.ok(!/;\s*Secure/i.test(sc), 'http の base_url では Secure を付けない');
  }
  res = await adminC.get('api/auth.php?a=me');
  r.ok(res.json && res.json.user && res.json.user.role === 'admin' && res.json.user.email === ADMIN && res.json.bootstrap === false,
    `登録後の me は admin・bootstrap:false — got ${show(res)}`);
  isErr(await anon.post('api/auth.php?a=invite-info', { token: adminInvite }), 404, 'invalid invite', '使用済みの招待は invite-info 不可');
  res = await register(new Client(), SoftAuthenticator.create(), adminInvite, 'x');
  r.ok(!(res.json && res.json.ok), `使用済みの招待では登録できない — got ${show(res)}`);
  const n0 = mails().length;
  res = await anon.post('api/auth.php?a=bootstrap', { email: ADMIN });
  isOk(res, 'bootstrap が偽のときも {ok:true}');
  r.eq(mails().length, n0, 'bootstrap が偽のときは招待を送らない');

  // ---- 4. logout → login ----
  const oldSession = adminC.cookie('rf_session');
  isOk(await adminC.post('api/auth.php?a=logout', {}), 'logout');
  const stale = new Client(); stale.jar.set('rf_session', oldSession);
  res = await stale.get('api/auth.php?a=me');
  r.ok(res.json && res.json.ok && res.json.user === null, `logout 後は旧セッションクッキーが無効 — got ${show(res)}`);
  res = await login(adminC, adminA);
  if (res.options) {
    const pk = res.options.publicKey;
    r.eq([pk.rpId, pk.userVerification, pk.timeout, Buffer.from(pk.challenge, 'base64url').length],
      [RPID, 'required', 300000, 32], 'login-options の publicKey');
    r.ok(!('allowCredentials' in pk), 'login-options に allowCredentials が無い');
  }
  r.ok(res.json && res.json.ok && res.json.user && res.json.user.role === 'admin', `管理者ログイン — got ${show(res)}`);
  res = await adminC.get('api/auth.php?a=me');
  r.ok(res.json && res.json.user && res.json.user.role === 'admin', 'ログイン後の me は admin');

  // ---- 5. 主催者の招待・登録 ----
  res = await adminC.post('api/admin.php?a=invite', { email: ORG1 });
  const inv1 = mustOk(res, '主催者 org1 の招待');
  r.ok(typeof inv1.mailed === 'boolean', 'invite の mailed は bool');
  r.ok(inv1.user && inv1.user.email === ORG1 && inv1.user.role === 'organizer', `invite の user は organizer — got ${JSON.stringify(inv1.user)}`);
  r.ok(typeof inv1.link === 'string' && inv1.link.startsWith(BASE + 'account.html?invite='), `invite の link — got ${inv1.link}`);
  const org1Token = inviteToken(inv1.link);
  const org1C = new Client(), org1A = SoftAuthenticator.create();
  res = await anon.post('api/auth.php?a=invite-info', { token: org1Token });
  r.ok(res.json && res.json.ok && res.json.email === ORG1 && res.json.role === 'organizer', `org1 の invite-info — got ${show(res)}`);
  const org1User = mustOk(await register(org1C, org1A, org1Token, 'org1'), 'org1 の登録').user;

  const org2C = new Client(), org2A = SoftAuthenticator.create();
  const inv2 = mustOk(await adminC.post('api/admin.php?a=invite', { email: ORG2 }), '主催者 org2 の招待');
  const org2User = mustOk(await register(org2C, org2A, inviteToken(inv2.link), 'org2'), 'org2 の登録').user;

  isErr(await org1C.get('api/admin.php'), 403, 'forbidden', 'organizer は admin.php GET 不可');
  isErr(await org1C.post('api/admin.php?a=invite', { email: ORG4 }), 403, 'forbidden', 'organizer は招待不可');
  isErr(await anon.get('api/admin.php'), 401, 'login required', '未ログインは admin.php 不可');

  res = await adminC.get('api/admin.php');
  const users = mustOk(res, 'admin.php GET').users || [];
  const uAdmin = users.find((u) => u.email === ADMIN), uOrg1 = users.find((u) => u.email === ORG1);
  r.ok(uAdmin && uAdmin.role === 'admin' && uAdmin.credentials === 1 && uAdmin.invitePending === false,
    `admin.php: 管理者の行 — got ${JSON.stringify(uAdmin)}`);
  r.ok(uOrg1 && uOrg1.role === 'organizer' && uOrg1.credentials === 1 && typeof uOrg1.events === 'number' &&
    typeof uOrg1.created === 'number' && 'disabled' in uOrg1, `admin.php: org1 の行 — got ${JSON.stringify(uOrg1)}`);

  // 同じ利用者への新しい招待で古い未使用の招待は無効
  const i4a = mustOk(await adminC.post('api/admin.php?a=invite', { email: ORG4 }), 'org4 の招待1');
  const i4b = mustOk(await adminC.post('api/admin.php?a=invite', { email: ORG4 }), 'org4 の招待2');
  isErr(await anon.post('api/auth.php?a=invite-info', { token: inviteToken(i4a.link) }), 404, 'invalid invite', '再招待で古い招待は無効');
  isOk(await anon.post('api/auth.php?a=invite-info', { token: inviteToken(i4b.link) }), '新しい招待は有効');
  res = await adminC.get('api/admin.php');
  const uOrg4 = ((res.json && res.json.users) || []).find((u) => u.email === ORG4);
  r.ok(uOrg4 && uOrg4.invitePending === true && uOrg4.credentials === 0, `admin.php: 未登録の org4 は invitePending — got ${JSON.stringify(uOrg4)}`);

  // ---- 6. イベント ----
  isErr(await anon.post('api/event.php', { name: '未ログイン' }), 401, 'login required', '未ログインのイベント作成');
  const ev1 = mustOk(await org1C.post('api/event.php', { name: 'org1 のラリー' }), 'org1 のイベント作成');
  r.ok(/^[A-Z0-9]{6}$/.test(ev1.code) && typeof ev1.orgKey === 'string' && ev1.name === 'org1 のラリー' && 'spec' in ev1,
    `イベント作成の応答 — got ${JSON.stringify(ev1)}`);
  r.ok(existsSync(join(dataDir, `ev_${ev1.code}.sqlite3`)), 'イベント DB が RALLYFLARE_DATA_DIR にできる');
  const ev2 = mustOk(await org2C.post('api/event.php', { name: 'org2 のラリー' }), 'org2 のイベント作成');

  res = await org1C.get('api/event.php?mine=1');
  let evs = mustOk(res, 'org1 の ?mine=1').events || [];
  const m1 = evs.find((e) => e.code === ev1.code);
  r.ok(m1 && m1.orgKey === ev1.orgKey && m1.name === 'org1 のラリー' && typeof m1.created === 'number' &&
    m1.hasTrack === false && typeof m1.cars === 'number' && 'entries' in m1, `?mine=1 に自分のイベント(orgKey 付き) — got ${JSON.stringify(m1)}`);
  r.ok(!evs.some((e) => e.code === ev2.code), '?mine=1 に他人のイベントは出ない');
  res = await adminC.get('api/event.php?mine=1');
  evs = mustOk(res, 'admin の ?mine=1').events || [];
  const a1 = evs.find((e) => e.code === ev1.code), a2 = evs.find((e) => e.code === ev2.code);
  r.ok(a1 && a2 && a1.owner === ORG1 && a2.owner === ORG2, `admin の ?mine=1 は全件・owner 付き — got ${JSON.stringify(evs)}`);
  isErr(await anon.get('api/event.php?mine=1'), 401, 'login required', '未ログインの ?mine=1');
  res = await anon.get(`api/event.php?event=${ev1.code}`);
  r.ok(res.json && res.json.ok && res.json.code === ev1.code && res.json.name === 'org1 のラリー', `公開 GET ?event= — got ${show(res)}`);

  // ---- 7. エントリー ----
  res = await org1C.post('api/entries.php?a=add', { event: ev1.code, cars: ['0', '00', '1', '2'] });
  const add = mustOk(res, 'entries add');
  r.eq(add.added, 4, 'entries add: added=4');
  r.eq((add.entries || []).map((e) => e.car), ['0', '00', '1', '2'], 'entries add: 登録順');
  const tok = Object.fromEntries((add.entries || []).map((e) => [e.car, e.token]));
  r.ok(Object.values(tok).every((t) => /^[A-Za-z0-9_-]{22}$/.test(t)), 'トークンは 22 文字の base64url');
  r.ok(tok['0'] && tok['00'] && tok['0'] !== tok['00'], '"0" と "00" は別トークン');
  res = await org1C.post('api/entries.php?a=add', { event: ev1.code, cars: ['1', '3'] });
  const add2 = mustOk(res, 'entries add(既存を含む)');
  r.eq(add2.added, 1, '既存ゼッケンは追加しない');
  r.eq(((add2.entries || []).find((e) => e.car === '1') || {}).token, tok['1'], '既存ゼッケンのトークンはそのまま');
  tok['3'] = ((add2.entries || []).find((e) => e.car === '3') || {}).token;
  res = await adminC.get(`api/entries.php?event=${ev1.code}`);
  const list = mustOk(res, 'admin は他人のイベントの entries GET 可');
  r.eq(list.name, 'org1 のラリー', 'entries GET: name');
  r.eq((list.entries || []).map((e) => e.car), ['0', '00', '1', '2', '3'], 'entries GET: 登録順');
  r.ok((list.entries || []).every((e) => e.lastSeen === null && typeof e.created === 'number'), 'entries GET: 受信前の lastSeen は null');
  isErr(await anon.get(`api/entries.php?event=${ev1.code}`), 401, 'login required', '未ログインの entries GET');

  const eo = async (car, token) => (await anon.get(`api/event.php?event=${ev1.code}&car=${encodeURIComponent(car)}&token=${encodeURIComponent(token)}`)).json;
  r.eq((await eo('0', tok['0']) || {}).entryOk, true, 'entryOk: 正しい組は真');
  r.eq((await eo('0', tok['00']) || {}).entryOk, false, 'entryOk: 他車のトークンは偽');
  r.eq((await eo('9', tok['0']) || {}).entryOk, false, 'entryOk: 未登録ゼッケンは偽');
  r.eq((await eo('0\n', tok['0']) || {}).entryOk, false, 'entryOk: 末尾に改行の付いたゼッケンは偽');
  isErr(await org1C.post('api/entries.php?a=add', { event: ev1.code, cars: ['5\n'] }), 400, 'invalid car number',
    'entries add: 末尾に改行の付いたゼッケンは不可');
  isErr(await org1C.post('api/entries.php?a=reissue', { event: ev1.code, car: '0\n' }), 400, 'invalid car number',
    'reissue: 末尾に改行の付いたゼッケンは不可');

  // ---- 8. ingest のトークン照合 ----
  const pt = { t: Date.now(), lat: 34.92, lon: 137.5, spd: 10, acc: 8 };
  const batch = (car, token) => ({ type: 'batch', event: ev1.code, car, ...(token === undefined ? {} : { token }), points: [pt] });
  isErr(await ingest(batch('0')), 403, 'invalid car token', 'ingest: トークン無し');
  isErr(await ingest(batch('0', 'AAAAAAAAAAAAAAAAAAAAAA')), 403, 'invalid car token', 'ingest: 違うトークン');
  isErr(await ingest(batch('0', tok['00'])), 403, 'invalid car token', 'ingest: 他車("00")のトークン');
  isErr(await ingest(batch('9', tok['0'])), 403, 'invalid car token', 'ingest: 未登録ゼッケン');
  isErr(await ingest({ type: 'batch', event: ev2.code, car: '0', token: tok['0'], points: [pt] }), 403, 'invalid car token',
    'ingest: entries の無いイベント');
  isOk(await ingest(batch('0', tok['0'])), 'ingest: 正しい組の batch');
  isOk(await ingest({ type: 'sos', event: ev1.code, car: '00', token: tok['00'], t: Date.now(), lat: 34.93, lon: 137.51 }),
    'ingest: 正しい組の sos');
  isOk(await ingest(batch('1', tok['1']), { origin: EVIL }), 'ingest は Origin 検査の対象外');

  res = await anon.get(`api/state.php?event=${ev1.code}&key=${ev1.orgKey}&init=1`);
  const st = mustOk(res, 'state.php');
  r.ok((st.points || []).some((p) => p[1] === '0' && p[3] === 34.92 && p[4] === 137.5), 'state.php に car "0" の点が見える');
  r.ok((st.events || []).some((e) => e[1] === '00' && e[3] === 'sos'), 'state.php に car "00" の SOS が見える');
  r.ok(!(st.points || []).some((p) => p[1] === '9'), '拒否した送信は保存されない');
  res = await org1C.get(`api/entries.php?event=${ev1.code}`);
  const ls = Object.fromEntries(((res.json && res.json.entries) || []).map((e) => [e.car, e.lastSeen]));
  r.ok(typeof ls['0'] === 'number' && ls['2'] === null, `entries の lastSeen(受信した車は ms・未受信は null) — got ${JSON.stringify(ls)}`);

  // reissue / remove
  res = await org1C.post('api/entries.php?a=reissue', { event: ev1.code, car: '0' });
  const re = mustOk(res, 'reissue');
  const new0 = ((re.entries || []).find((e) => e.car === '0') || {}).token;
  r.ok(new0 && new0 !== tok['0'], 'reissue でトークンが変わる');
  isErr(await ingest(batch('0', tok['0'])), 403, 'invalid car token', 'reissue 後の旧トークン');
  isOk(await ingest(batch('0', new0)), 'reissue 後の新トークン');
  res = await org1C.post('api/entries.php?a=remove', { event: ev1.code, cars: ['1'] });
  const rm = mustOk(res, 'remove');
  r.eq(rm.removed, 1, 'remove: removed=1');
  r.ok(!(rm.entries || []).some((e) => e.car === '1'), 'remove 後の一覧に無い');
  isErr(await ingest(batch('1', tok['1'])), 403, 'invalid car token', 'remove 後の送信');
  r.eq((await eo('1', tok['1']) || {}).entryOk, false, 'remove 後の entryOk は偽');
  res = await anon.get(`api/state.php?event=${ev1.code}&key=${ev1.orgKey}&init=1`);
  r.ok(((res.json && res.json.points) || []).some((p) => p[1] === '1'), 'remove しても受信済みの位置は消えない');

  // 他の主催者
  isErr(await org2C.get(`api/entries.php?event=${ev1.code}`), 403, 'forbidden', '他の主催者の entries GET');
  isErr(await org2C.post('api/entries.php?a=add', { event: ev1.code, cars: ['5'] }), 403, 'forbidden', '他の主催者の entries add');
  isErr(await org2C.post('api/entries.php?a=reissue', { event: ev1.code, car: '0' }), 403, 'forbidden', '他の主催者の reissue');
  isErr(await org2C.post('api/event.php?a=delete', { event: ev1.code }), 403, 'forbidden', '他の主催者のイベント削除');
  r.ok(existsSync(join(dataDir, `ev_${ev1.code}.sqlite3`)), '拒否された削除でファイルは残る');

  // コース(track.php): 保存と編集用の読み出しは所有者か admin のログインだけ。主催者キーでは保存できない
  const TM = (await import('./lib/scenario.mjs')).demoTrackModel();
  const TM_FEATURES = TM.features.length;
  isErr(await anon.post('api/track.php', { event: ev1.code, key: ev1.orgKey, track: TM }), 401, 'login required', '主催者キーだけの track 保存は 401');
  isErr(await org2C.post('api/track.php', { event: ev1.code, key: ev1.orgKey, track: TM }), 403, 'forbidden', '他の主催者の track 保存は 403(キーを知っていても)');
  isErr(await org1C.post('api/track.php', { event: ev1.code, track: TM }, { origin: EVIL }), 403, 'bad origin', 'bad Origin の track 保存');
  res = await anon.get(`api/track.php?event=${ev1.code}`);
  r.ok(res.status === 200 && res.json.track === null, '拒否された保存ではコースは未登録のまま');
  isOk(await org1C.post('api/track.php', { event: ev1.code, track: TM }), '所有者の track 保存');
  isOk(await adminC.post('api/track.php', { event: ev1.code, track: TM }), 'admin の track 保存');
  res = await org1C.post('api/track.php', { event: ev1.code, track: { type: 'FeatureCollection', features: [] } });
  r.ok(res.status === 422, '所有者でも不正な track-model は 422: ' + show(res));
  res = await anon.get(`api/track.php?event=${ev1.code}`);
  r.ok(res.status === 200 && res.json.track && res.json.track.features.length === TM_FEATURES, '保存したコースは公開の GET で読める(競技者画面・管制が使う)');
  isErr(await anon.get(`api/track.php?event=${ev1.code}&edit=1`), 401, 'login required', '未ログインの track 編集用 GET');
  isErr(await org2C.get(`api/track.php?event=${ev1.code}&edit=1`), 403, 'forbidden', '他の主催者の track 編集用 GET');
  res = await org1C.get(`api/track.php?event=${ev1.code}&edit=1`);
  r.ok(res.status === 200 && res.json.ok && res.json.track.features.length === TM_FEATURES, '所有者の track 編集用 GET');

  // ---- 9. 異常系 ----
  // Origin ヘッダ
  isErr(await org1C.post('api/event.php', { name: 'x' }, { origin: EVIL }), 403, 'bad origin', 'bad Origin の event POST');
  isErr(await org1C.post('api/entries.php?a=add', { event: ev1.code, cars: ['7'] }, { origin: EVIL }), 403, 'bad origin', 'bad Origin の entries POST');
  isErr(await anon.post('api/auth.php?a=login-options', {}, { origin: EVIL }), 403, 'bad origin', 'bad Origin の auth POST');
  isErr(await adminC.post('api/admin.php?a=invite', { email: ORG4 }, { origin: EVIL }), 403, 'bad origin', 'bad Origin の admin POST');
  isOk(await org1C.post('api/entries.php?a=add', { event: ev1.code, cars: ['7'] }, { origin: null }), 'Origin ヘッダ無しの POST は通る');

  // 登録の異常(org3 の招待で。失敗しても招待は使用済みにならない前提)
  const inv3 = mustOk(await adminC.post('api/admin.php?a=invite', { email: ORG3 }), 'org3 の招待');
  const t3 = inviteToken(inv3.link);
  const regBad = async (bad, msg) => {
    const res = await register(new Client(), SoftAuthenticator.create(), t3, 'x', bad);
    r.ok(res.status >= 400 && res.status < 500 && res.json && res.json.ok === false, `登録の異常(${msg})は 4xx — got ${show(res)}`);
  };
  await regBad({ origin: EVIL }, 'origin 違い');
  await regBad({ rpId: 'evil.example.org' }, 'rpIdHash 違い');
  await regBad({ flags: FLAG_UP | FLAG_AT }, 'UV フラグ無し');
  await regBad({ flags: FLAG_UV | FLAG_AT }, 'UP フラグ無し');
  await regBad({ flags: FLAG_UP | FLAG_UV }, 'AT フラグ無し');
  await regBad({ type: 'webauthn.get' }, 'type 違い');
  await regBad({ challenge: Buffer.alloc(32, 1).toString('base64url') }, 'challenge 違い');
  await regBad({ credentialId: Buffer.alloc(16, 2).toString('base64url') }, 'credential.id と authenticatorData の不一致');
  {
    const c = new Client(), a = SoftAuthenticator.create();
    const ok = await register(c, a, t3, 'org3');
    isOk(ok, '異常な登録の後でも同じ招待で正しく登録できる');
    // 同じ challengeId の再利用
    const again = await c.post('api/auth.php?a=register-finish', ok.body);
    r.ok(again.json && again.json.ok === false && again.status >= 400 && again.status < 500, `登録 challenge の再利用は不可 — got ${show(again)}`);
  }

  // ログインの異常
  const loginBad = async (bad, msg) => {
    isErr(await login(new Client(), org1A, bad), 401, 'login failed', `ログインの異常(${msg})`);
  };
  await loginBad({ origin: EVIL }, 'origin 違い');
  await loginBad({ rpId: 'evil.example.org' }, 'rpIdHash 違い');
  await loginBad({ flags: FLAG_UP }, 'UV フラグ無し');
  await loginBad({ flags: FLAG_UV }, 'UP フラグ無し');
  await loginBad({ type: 'webauthn.create' }, 'type 違い');
  await loginBad({ challenge: Buffer.alloc(32, 1).toString('base64url') }, 'challenge 違い');
  await loginBad({ tamperSignature: true }, '署名改ざん');
  await loginBad({ signCount: 1 }, 'signCount 巻き戻し');
  await loginBad({ credentialId: Buffer.alloc(16, 3).toString('base64url') }, '未登録の credential');
  {
    const c = new Client();
    const o = mustOk(await c.post('api/auth.php?a=login-options', {}), 'login-options');
    const cred = org1A.login({ challenge: o.publicKey.challenge, rpId: RPID, origin: ORIGIN });
    isOk(await c.post('api/auth.php?a=login-finish', { challengeId: o.challengeId, credential: cred }), '正しいログイン');
    const cred2 = org1A.login({ challenge: o.publicKey.challenge, rpId: RPID, origin: ORIGIN });
    isErr(await c.post('api/auth.php?a=login-finish', { challengeId: o.challengeId, credential: cred2 }), 401, 'login failed', 'ログイン challenge の再利用');
    // 失敗した finish でも challenge は消える
    const o2 = mustOk(await c.post('api/auth.php?a=login-options', {}), 'login-options');
    const badCred = org1A.login({ challenge: o2.publicKey.challenge, rpId: RPID, origin: EVIL });
    isErr(await c.post('api/auth.php?a=login-finish', { challengeId: o2.challengeId, credential: badCred }), 401, 'login failed', '失敗する finish');
    const retry = org1A.login({ challenge: o2.publicKey.challenge, rpId: RPID, origin: ORIGIN });
    isErr(await c.post('api/auth.php?a=login-finish', { challengeId: o2.challengeId, credential: retry }), 401, 'login failed', '失敗した finish の challenge は再利用できない');
  }

  // パスキーの追加・一覧・削除(ログイン中の register-options)
  {
    const sub = SoftAuthenticator.create();
    const add = await register(org1C, sub, null, 'サブ端末');
    if (add.options) {
      r.ok((add.options.publicKey.excludeCredentials || []).some((x) => x.type === 'public-key' && x.id === org1A.credentialId),
        '端末追加の excludeCredentials に既存のパスキー');
    }
    isOk(add, 'ログイン中の端末追加');
    res = await org1C.get('api/auth.php?a=credentials');
    const creds = mustOk(res, 'credentials').credentials || [];
    r.eq(creds.length, 2, 'credentials は2件');
    const subRow = creds.find((x) => x.label === 'サブ端末');
    r.ok(subRow && 'id' in subRow && 'created' in subRow && 'lastUsed' in subRow, `credentials の行 — got ${JSON.stringify(creds)}`);
    // サブ端末でもログインしておく(この端末を失くした想定)
    const lostC = new Client();
    isOk(await login(lostC, sub), 'サブ端末でログイン');
    if (subRow) isOk(await org1C.post('api/auth.php?a=credential-delete', { id: subRow.id }), 'credential-delete');
    isErr(await login(new Client(), sub), 401, 'login failed', '削除したパスキーではログインできない');
    res = await lostC.get('api/auth.php?a=me');
    r.ok(res.json && res.json.ok && res.json.user === null, `credential-delete で他の端末のセッションも消える — got ${show(res)}`);
    isErr(await lostC.post('api/event.php', { name: 'x' }), 401, 'login required', 'credential-delete 後、他の端末ではイベントを作れない');
    res = await org1C.get('api/auth.php?a=me');
    r.ok(res.json && res.json.user && res.json.user.email === ORG1, `credential-delete をした端末はログインしたまま — got ${show(res)}`);
    const left = ((await org1C.get('api/auth.php?a=credentials')).json || {}).credentials || [];
    if (left.length === 1) isErr(await org1C.post('api/auth.php?a=credential-delete', { id: left[0].id }), 400, 'last credential', '最後の1個は消せない');
    else r.ok(false, `削除後の credentials が1件でない — got ${JSON.stringify(left)}`);
    isErr(await anon.get('api/auth.php?a=credentials'), 401, 'login required', '未ログインの credentials');
  }

  // ---- 10. 停止 / 再開 ----
  isOk(await adminC.post('api/admin.php?a=disable', { id: org1User.id, disabled: true }), 'org1 を停止');
  res = await org1C.get('api/auth.php?a=me');
  r.ok(res.json && res.json.ok && res.json.user === null, `停止で既存セッションが無効 — got ${show(res)}`);
  isErr(await org1C.post('api/event.php', { name: 'x' }), 401, 'login required', '停止後のイベント作成');
  isErr(await login(new Client(), org1A), 401, 'login failed', '停止中はログイン不可');
  isErr(await adminC.post('api/admin.php?a=disable', { id: adminUser.id, disabled: true }), 400, null, '自分自身は停止できない');
  isErr(await adminC.post('api/admin.php?a=invite', { email: adminUser.email, reset: true }), 400, 'cannot reset yourself',
    '自分自身のパスキーは初期化できない(締め出し防止)');
  isOk(await adminC.get('api/admin.php'), '自分自身の初期化を拒否した後も管理者のセッションは有効');
  isOk(await adminC.post('api/admin.php?a=disable', { id: org1User.id, disabled: false }), 'org1 を再開');
  isOk(await login(org1C, org1A), '再開後はログインできる');

  // 停止中の利用者は招待リンクでパスキーを登録できない(停止で未使用の招待も消える)
  if (uOrg4) {
    const i4c = mustOk(await adminC.post('api/admin.php?a=invite', { email: ORG4 }), 'org4 の招待3');
    isOk(await adminC.post('api/admin.php?a=disable', { id: uOrg4.id, disabled: true }), 'org4 を停止');
    isErr(await anon.post('api/auth.php?a=invite-info', { token: inviteToken(i4c.link) }), 404, 'invalid invite', '停止で未使用の招待は無効');
    const i4d = mustOk(await adminC.post('api/admin.php?a=invite', { email: ORG4 }), '停止中の org4 への招待');
    isErr(await anon.post('api/auth.php?a=invite-info', { token: inviteToken(i4d.link) }), 404, 'invalid invite', '停止中の利用者の招待は invite-info 不可');
    const c4 = new Client();
    res = await register(c4, SoftAuthenticator.create(), inviteToken(i4d.link), 'org4');
    isErr(res, 404, 'invalid invite', '停止中の利用者は招待リンクで登録できない');
    r.ok(!c4.cookie('rf_session'), '停止中の登録の試みでセッションは出ない');
    isOk(await adminC.post('api/admin.php?a=disable', { id: uOrg4.id, disabled: false }), 'org4 を再開');
    isOk(await anon.post('api/auth.php?a=invite-info', { token: inviteToken(i4d.link) }), '再開後は停止中に出した招待が有効');
  } else {
    r.ok(false, 'org4 の行が無い');
  }

  // ---- 11. パスキーを初期化して再招待 ----
  const inv2r = mustOk(await adminC.post('api/admin.php?a=invite', { email: ORG2, reset: true }), 'org2 を reset 付きで再招待');
  res = await org2C.get('api/auth.php?a=me');
  r.ok(res.json && res.json.ok && res.json.user === null, `reset で org2 のセッションが消える — got ${show(res)}`);
  isErr(await login(new Client(), org2A), 401, 'login failed', 'reset 後は旧パスキーでログインできない');
  const org2A2 = SoftAuthenticator.create();
  res = await register(org2C, org2A2, inviteToken(inv2r.link), 'org2 新端末');
  r.ok(res.json && res.json.ok && res.json.user && res.json.user.id === org2User.id && res.json.user.role === 'organizer',
    `reset 後の再登録は同じ利用者 — got ${show(res)}`);
  isOk(await login(new Client(), org2A2), '新しいパスキーでログイン');

  // ---- 12. イベント削除 ----
  isOk(await org1C.post('api/event.php?a=delete', { event: ev1.code }), '所有者がイベント削除');
  r.ok(!existsSync(join(dataDir, `ev_${ev1.code}.sqlite3`)), '削除でイベント DB ファイルが消える');
  isErr(await anon.get(`api/event.php?event=${ev1.code}`), 404, 'event not found', '削除後の GET ?event=');
  isOk(await adminC.post('api/event.php?a=delete', { event: ev2.code }), 'admin は他人のイベントも削除できる');
  r.ok(!existsSync(join(dataDir, `ev_${ev2.code}.sqlite3`)), 'admin の削除でもファイルが消える');
  res = await adminC.get('api/event.php?mine=1');
  r.eq(((res.json && res.json.events) || []).length, 0, '削除後は ?mine=1 から消える');

  // ---- 13. 知らない操作(400)と GET/POST の取り違え(405) ----
  isErr(await anon.get('api/auth.php?a=foo'), 400, 'unknown action', 'auth.php GET ?a=foo');
  isErr(await anon.post('api/auth.php?a=foo', {}), 400, 'unknown action', 'auth.php POST ?a=foo');
  isErr(await anon.get('api/auth.php?a=login-options'), 405, 'method not allowed', 'auth.php GET ?a=login-options');
  isErr(await anon.post('api/auth.php?a=credentials', {}), 405, 'method not allowed', 'auth.php POST ?a=credentials');
  isErr(await anon.post('api/auth.php?a=me', {}), 405, 'method not allowed', 'auth.php POST ?a=me');
  isErr(await adminC.get('api/admin.php?a=foo'), 400, 'unknown action', 'admin.php GET ?a=foo');
  isErr(await adminC.post('api/admin.php?a=foo', {}), 400, 'unknown action', 'admin.php POST ?a=foo');
  isErr(await adminC.post('api/admin.php', {}), 400, 'unknown action', 'admin.php POST(a なし)');
  isErr(await adminC.get('api/admin.php?a=invite'), 405, 'method not allowed', 'admin.php GET ?a=invite');
  isErr(await adminC.get('api/entries.php?a=foo&event=ABCDEF'), 400, 'unknown action', 'entries.php GET ?a=foo');
  isErr(await adminC.post('api/entries.php?a=foo', {}), 400, 'unknown action', 'entries.php POST ?a=foo');
  isErr(await adminC.post('api/entries.php', {}), 400, 'unknown action', 'entries.php POST(a なし)');
  isErr(await adminC.get('api/entries.php?a=add'), 405, 'method not allowed', 'entries.php GET ?a=add');
  isErr(await adminC.post('api/event.php?a=foo', {}), 400, 'unknown action', 'event.php POST ?a=foo');
  isErr(await anon.get('api/ingest.php'), 405, 'method not allowed', 'ingest.php GET');

  // ---- 14. 回数制限(429)。同じ IP の枠を使い切るので最後に流す ----
  // 固定窓なので、窓の境目をまたいでも見つかるように上限の2倍まで送る
  async function until429(send, max) {
    const seen = [];
    for (let i = 0; i < max; i++) {
      const res = await send();
      seen.push(res.status);
      if (res.status === 429) return { res, seen };
    }
    return { res: null, seen };
  }
  {
    const ev = mustOk(await adminC.post('api/event.php', { name: '回数制限' }), '回数制限用のイベント作成');
    const add = mustOk(await adminC.post('api/entries.php?a=add', { event: ev.code, cars: ['1'] }), '回数制限用のエントリー');
    const good = ((add.entries || [])[0] || {}).token;
    const msg = (token) => ({ type: 'batch', event: ev.code, car: '1', token, points: [{ t: Date.now(), lat: 34.9, lon: 137.5 }] });
    const { res: r429, seen } = await until429(() => ingest(msg('AAAAAAAAAAAAAAAAAAAAAA')), 130);
    r.ok(r429 !== null && r429.json && r429.json.error === 'too many requests',
      `ingest: 偽トークンの 403 が 5 分 60 回を超えると 429 — got ${seen.join(',')}`);
    r.ok(seen.slice(0, -1).every((s) => s === 403), 'ingest: 429 までは 403');
    isOk(await ingest(msg(good)), 'ingest: 429 のあいだも正しいトークンの送信は通る');
    const q = (token) => anon.get(`api/event.php?event=${ev.code}&car=1&token=${encodeURIComponent(token)}`);
    isErr(await q('AAAAAAAAAAAAAAAAAAAAAA'), 429, 'too many requests', 'entryOk: ingest と同じ枠を超えたら偽の問い合わせは 429');
    res = await q(good);
    r.ok(res.status === 200 && res.json && res.json.entryOk === true, `entryOk: 正しい組は 429 にならない — got ${show(res)}`);
  }
  {
    const { res: r429, seen } = await until429(() => anon.post('api/auth.php?a=login-options', {}), 70);
    r.ok(r429 !== null && r429.json && r429.json.error === 'too many requests',
      `login-options: 5 分 30 回を超えると 429 — got ${seen.join(',')}`);
  }
  {
    const { res: r429, seen } = await until429(() => anon.post('api/auth.php?a=bootstrap', { email: ADMIN }), 12);
    r.ok(r429 !== null && r429.json && r429.json.error === 'too many requests',
      `bootstrap: 15 分 5 回を超えると 429 — got ${seen.join(',')}`);
  }
}

let crashed = null;
try {
  await main();
} catch (e) {
  crashed = e;
  r.ok(false, '例外: ' + (e && e.stack ? e.stack : e));
} finally {
  server.kill();
  await sleep(300);
  try { rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { r.note('一時ディレクトリを消せない: ' + e.message); }
}
if (crashed && serverLog) r.note('php -S のログ(末尾):\n' + serverLog);
process.exit(r.done().ok ? 0 : 1);
