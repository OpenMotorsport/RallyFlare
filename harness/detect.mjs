#!/usr/bin/env node
// harness/detect.mjs — public/packs/rally/ruleset.json を JS 参照エンジンで評価し、golden シナリオと照合する。
// ルールセット(データ)としきい値表(docs/rally-mvp.md 5.3)の食い違いをここで検出する。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeReport } from './lib/tap.mjs';
import { evaluate, expandSamples } from './lib/detect-reference.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const V = JSON.parse(readFileSync(join(root, 'harness', 'vectors', 'detect-scenarios.json'), 'utf8'));
const ruleset = JSON.parse(readFileSync(join(root, V.ruleset), 'utf8'));
const r = makeReport('detect');

for (const scn of V.scenarios) {
  const samples = expandSamples(scn);
  const events = scn.events || [];
  for (const c of scn.checks) {
    const alerts = evaluate(ruleset, samples, events, c.atSec);
    const tag = `${scn.id} @${c.atSec}s`;
    if (c.none) { r.eq(alerts, [], `${tag}: アラートなし`); continue; }
    const hit = alerts.find((a) => a.type === c.type);
    if (c.absent) { r.ok(!hit, `${tag}: ${c.type} が出ない`); continue; }
    r.ok(!!hit && hit.level === c.level, `${tag}: ${c.type}=${c.level}(got ${hit ? hit.level : 'なし'})`);
    if (c.evidence) r.eq(hit && hit.evidence, c.evidence, `${tag}: ${c.type} の証跡`);
  }
}

process.exit(r.done().ok ? 0 : 1);
