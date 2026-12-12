#!/usr/bin/env node
// harness/entry-list.mjs — エントリーリストの純ロジック(public/lib/entry-list.js)を docs/auth.md 5.1 の規則どおりか検査する。
// parseEntrySpec(区切り・全角・範囲・ゼロ埋め・桁違いエラー・重複・500 台・不正文字)/ compareCarNo / driverUrl。
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeReport } from './lib/tap.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const E = createRequire(import.meta.url)(join(root, 'public', 'lib', 'entry-list.js'));
const r = makeReport('entry-list');
const P = E.parseEntrySpec;
const cars = (s) => P(s).cars;
const errs = (s) => P(s).errors.length;

// ---- 基本・区切り ----
r.eq(P('0, 00, 1-3, S1'), { cars: ['0', '00', '1', '2', '3', 'S1'], errors: [] }, '契約の例 "0, 00, 1-3, S1"');
r.eq(P(''), { cars: [], errors: [] }, '空文字は 0 台・エラーなし');
r.eq(P('  \n , 、 '), { cars: [], errors: [] }, '区切りだけは 0 台・エラーなし');
r.eq(P(undefined), { cars: [], errors: [] }, 'undefined も空扱い');
r.eq(cars('1,2、3 4\n5\t6\r\n7'), ['1', '2', '3', '4', '5', '6', '7'], '区切りは , 、 空白 タブ 改行');
r.eq(cars('1,,2'), ['1', '2'], '連続した区切りは空項目を作らない');

// ---- "0" と "00" の区別・大文字小文字 ----
r.eq(cars('0 00 000'), ['0', '00', '000'], '"0" "00" "000" は別の車');
r.eq(cars('a1 A1'), ['a1', 'A1'], '大文字小文字を区別する');
r.eq(cars('007'), ['007'], '単独の先頭 0 付きはそのまま(数値にしない)');
r.eq(cars('S1 8A car_1 x-y'), ['S1', '8A', 'car_1', 'x-y'], '英数字と _ - の特殊ゼッケン');

// ---- 全角・〜 の正規化 ----
r.eq(cars('１，２、３'), ['1', '2', '3'], '全角数字・全角カンマ');
r.eq(cars('Ｓ１　ａ２'), ['S1', 'a2'], '全角英字・全角空白');
r.eq(cars('1〜3'), ['1', '2', '3'], '〜(U+301C)は範囲');
r.eq(cars('1～3'), ['1', '2', '3'], '～(U+FF5E)は範囲');
r.eq(cars('1~3'), ['1', '2', '3'], '~ は範囲');
r.eq(cars('1ー3'), ['1', '2', '3'], 'ー(長音)は範囲');
r.eq(cars('1−3'), ['1', '2', '3'], '−(U+2212)は範囲');
r.eq(cars('１－３'), ['1', '2', '3'], '全角ハイフンマイナスは範囲');
r.eq(cars('０１〜０３'), ['01', '02', '03'], '全角のゼロ埋め範囲');

// ---- 範囲 ----
r.eq(cars('1-60').length, 60, '1-60 は 60 台');
r.eq(cars('1-60')[59], '60', '1-60 の末尾は "60"');
r.eq(cars('5-5'), ['5'], '始点 = 終点 は 1 台');
r.eq(cars('0-2'), ['0', '1', '2'], '0 始まりの範囲(1桁の 0 は先頭 0 扱いしない)');
r.eq(cars('0-10').slice(-2), ['9', '10'], '0-10 は桁数が違ってもゼロ埋めしない(エラーにもしない)');
r.ok(errs('3-1') === 1 && cars('3-1').length === 0, '始点 > 終点 はエラー');
r.eq(cars('1 - 3'), ['1', '2', '3'], '"-" の前後に空白がある範囲も範囲');
r.eq(cars('1 〜 60').length, 60, '"1 〜 60" は 60 台');
r.eq(cars('1- 3, 4 -6'), ['1', '2', '3', '4', '5', '6'], '"-" の片側だけ空白でも範囲');
r.ok(errs('-') === 1 && cars('-').length === 0, '"-" だけの項目はエラー(車にしない)');
r.ok(errs('_') === 1 && errs('--') === 1, '"_" "--" だけの項目はエラー');
r.ok(errs('1-') === 1 && errs('-3') === 1, '"-" で始まる/終わる項目はエラー');
r.ok(errs('S1 - S3') === 1 && cars('S1 - S3').join() === 'S1,S3', '英字ゼッケンの間の " - " は範囲にならず、"-" はエラー');
r.ok(errs('1\n-\n3') === 1 && cars('1\n-\n3').join() === '1,3', '改行で区切った "-" は範囲にしない("-" はエラー)');
r.eq(P('3-1, 7').cars, ['7'], 'エラーの項目があっても他の項目は展開する');

// ---- ゼロ埋め ----
r.eq(cars('01-09'), ['01', '02', '03', '04', '05', '06', '07', '08', '09'], '01-09 は2桁でゼロ埋め');
r.eq(cars('08-11'), ['08', '09', '10', '11'], '08-11 は2桁で展開');
r.eq(cars('001-003'), ['001', '002', '003'], '001-003 は3桁でゼロ埋め');
r.eq(cars('00-02'), ['00', '01', '02'], '00-02 は "00" から');
r.eq(cars('09-10'), ['09', '10'], '始点だけ先頭 0 でも同じ桁数ならゼロ埋め');
r.eq(cars('10-12'), ['10', '11', '12'], '先頭 0 なしの同桁範囲はそのまま');
r.ok(errs('01-100') === 1 && cars('01-100').length === 0, '01-100(桁違いで先頭 0)はエラー');
r.ok(errs('1-010') === 1, '1-010(終点だけ先頭 0・桁違い)はエラー');
r.ok(errs('001-01') === 1, '001-01 は桁違いでエラー');
r.ok(P('01-100').errors[0].includes('01-100'), 'エラー文に項目が入る');

// ---- 不正文字・長さ ----
r.ok(errs('A.1') === 1, '"." は不正');
r.ok(errs('#5') === 1, '"#" は不正');
r.ok(errs('あ') === 1, 'かなは不正');
r.ok(errs('1/2') === 1, '"/" は不正');
r.eq(cars('ABCDEFGHIJKL'), ['ABCDEFGHIJKL'], '12 文字は可');
r.ok(errs('ABCDEFGHIJKLM') === 1, '13 文字はエラー');
r.ok(errs('0000000000001-0000000000002') === 1, '13 桁の範囲はエラー');
r.eq(P('A.1 2').cars, ['2'], '不正な項目を除いて残りは展開');
r.eq(P('#5 A.1').errors.length, 2, '不正な項目ごとにエラー');

// ---- 重複 ----
r.eq(cars('3 1 3 2 1'), ['3', '1', '2'], '重複は最初の1つだけ残す(入力順を保つ)');
r.eq(cars('2, 1-3, 3'), ['2', '1', '3'], '範囲と単独の重複も除く');
r.eq(cars('1-3, 01-03'), ['1', '2', '3', '01', '02', '03'], '"1" と "01" は別の車');

// ---- 500 台 ----
r.eq(P('1-500'), { cars: cars('1-500'), errors: [] }, '1-500(ちょうど500台)はエラーなし');
r.eq(cars('1-500').length, 500, '1-500 は 500 台');
r.ok(errs('1-501') === 1, '1-501 は 500 台超でエラー');
r.ok(errs('1-500, X') === 1, '範囲 500 台 + 1 台でエラー');
r.ok(errs('1-500, 1, 250') === 0, '500 台 + 重複だけならエラーなし');
r.ok(errs('1-500, 1-500') === 0, '同じ範囲の繰り返しは重複なのでエラーなし');
{
  const t0 = Date.now();
  const res = P('1-999999999999');
  r.ok(res.errors.length === 1 && Date.now() - t0 < 1000, '巨大な範囲は展開しきらずに 500 台超のエラー');
  r.ok(res.cars.length <= 500, '500 台超のときも cars は 500 台以内');
}

// ---- compareCarNo ----
{
  const want = ['0', '00', '1', '2', '10', '8A', 'S1'];
  const shuffled = ['S1', '10', '00', '8A', '2', '0', '1'];
  r.eq(shuffled.slice().sort(E.compareCarNo), want, '契約の例 0 < 00 < 1 < 2 < 10 < 8A < S1');
  r.eq(shuffled.slice().reverse().sort(E.compareCarNo), want, '入力順に依らない');
  r.eq(['000', '00', '0'].sort(E.compareCarNo), ['0', '00', '000'], '同値は文字列長順');
  r.eq(['010', '10', '9', '011'].sort(E.compareCarNo), ['9', '10', '010', '011'], '数値 → 長さ → 文字列');
  r.eq(['S10', 'S2', 'S1'].sort(E.compareCarNo), ['S1', 'S2', 'S10'], '英字ゼッケン内の数字も数値順');
  r.eq(['b', 'B', 'a', 'A'].sort(E.compareCarNo), ['A', 'B', 'a', 'b'], '英字は文字列順(大文字小文字を区別して決まる)');
  r.eq(['12345678901234567890', '9'].sort(E.compareCarNo), ['9', '12345678901234567890'], '大きな数字も桁数で正しく比べる');
  const all = ['0', '00', '1', '2', '10', '8A', 'S1', 'S2', 'S10', 'a1', 'A1', '01', '_1', '-1'];
  let total = true, anti = true;
  for (const a of all) for (const b of all) {
    const c = E.compareCarNo(a, b);
    if (a !== b && c === 0) total = false;
    if (Math.sign(c) !== -Math.sign(E.compareCarNo(b, a))) anti = false;
  }
  r.ok(total, '異なるゼッケンは同順位にならない');
  r.ok(anti, '比較は反対称');
  r.eq(E.compareCarNo(5, '5'), 0, '数値で渡されても文字列として比べる');
}

// ---- driverUrl ----
r.eq(E.driverUrl('https://rallyflare.example.org/entries.html?event=ABC234', 'ABC234', '00', 'tok_-AZ09'),
  'https://rallyflare.example.org/driver.html?event=ABC234&car=00&token=tok_-AZ09', 'driverUrl: 同じ階層の driver.html の絶対 URL');
r.eq(E.driverUrl('https://example.org/sub/dir/entries.html', 'ABC234', '1', 't'),
  'https://example.org/sub/dir/driver.html?event=ABC234&car=1&token=t', 'driverUrl: サブフォルダ配置でも相対で解決');
r.eq(E.driverUrl('http://localhost:8330/', 'E1', 'S1', 'x'),
  'http://localhost:8330/driver.html?event=E1&car=S1&token=x', 'driverUrl: 基底がディレクトリ');
{
  const u = new URL(E.driverUrl('https://example.org/', 'EV', 'a b', 'x+y/z='));
  r.eq([u.searchParams.get('event'), u.searchParams.get('car'), u.searchParams.get('token')], ['EV', 'a b', 'x+y/z='],
    'driverUrl: 値はエンコードされ、URLSearchParams で元に戻る');
}

process.exit(r.done().ok ? 0 : 1);
