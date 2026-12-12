#!/usr/bin/env node
// harness/track-model.mjs — track-model バリデータの JS(public/js/geo.js)/ PHP(public/api/lib/track_model.php)二重実装を
// 共有ベクタ(harness/vectors/track-model.json)に通し、期待判定との一致と JS/PHP 相互の一致を検査する。
// php が PATH に無ければ PHP 側はスキップする(JS 側だけ検査)。
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeReport } from './lib/tap.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const LapGeo = createRequire(import.meta.url)(join(root, 'public', 'js', 'geo.js'));
const V = JSON.parse(readFileSync(join(here, 'vectors', 'track-model.json'), 'utf8'));
const r = makeReport('track-model');

// 上限境界のケースはベクタに実体を持たず、最小正常モデルから生成する(features 上限 200 / リング頂点上限 200)。
const base = V.cases.find((c) => c.id === 'ok_minimal').input;
function generate(kind) {
  const tm = JSON.parse(JSON.stringify(base));
  const m = /^features(\d+)$/.exec(kind);
  const g = /^ring(\d+)$/.exec(kind);
  if (m) {
    const f = tm.features[0];
    tm.features = Array.from({ length: Number(m[1]) }, (_, i) =>
      ({ ...f, properties: { ...f.properties, id: 'SS' + i } }));
  } else if (g) {
    // n 点(閉じ点を含む)の円に近いリング
    const n = Number(g[1]);
    const ring = Array.from({ length: n - 1 }, (_, i) => {
      const a = (2 * Math.PI * i) / (n - 1);
      return [137.5 + 0.01 * Math.cos(a), 34.92 + 0.01 * Math.sin(a)];
    });
    ring.push(ring[0].slice());
    tm.features[0].geometry.coordinates = [ring];
  } else {
    throw new Error('unknown generate kind: ' + kind);
  }
  return tm;
}
const inputs = V.cases.map((c) => (c.generate ? generate(c.generate) : c.input));

const jsErrs = inputs.map((tm) => LapGeo.validateTrackModel(tm));
let phpErrs = null;
const php = spawnSync('php', [join(here, 'lib', 'validate-track-model.php')],
  { input: JSON.stringify(inputs), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
if (php.error || php.status !== 0) {
  r.note('php を実行できないため PHP 側をスキップ: ' + (php.error ? php.error.message : php.stderr.trim()));
} else {
  phpErrs = JSON.parse(php.stdout);
}

V.cases.forEach((c, i) => {
  r.ok((jsErrs[i].length === 0) === c.expectValid, `${c.id}: JS valid=${jsErrs[i].length === 0}(期待 ${c.expectValid})`);
  if (!phpErrs) return;
  r.ok((phpErrs[i].length === 0) === c.expectValid, `${c.id}: PHP valid=${phpErrs[i].length === 0}(期待 ${c.expectValid})`);
  r.eq(phpErrs[i], jsErrs[i], `${c.id}: JS と PHP のエラー内容が一致`);
});

process.exit(r.done().ok ? 0 : 1);
