#!/usr/bin/env node
// harness/run-all.mjs — 全テストを順に実行する。1本でも失敗すれば終了コード 1。
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const RUNNERS = [
  'harness/track-model.mjs',
  'harness/detect.mjs',
  'harness/detect-engine.mjs',
  'harness/ui-logic.mjs',
  'harness/entry-list.mjs',
  'harness/auth-api.mjs',
];

const failed = [];
for (const rel of RUNNERS) {
  const res = spawnSync(process.execPath, [join(root, rel)], { encoding: 'utf8' });
  const out = (res.stdout || '') + (res.stderr || '');
  const summary = out.trim().split('\n').filter((l) => /^\[.+\] \d+ passed/.test(l)).pop() || '(集計行なし)';
  console.log((res.status === 0 ? 'ok   ' : 'FAIL ') + rel + '  ' + summary);
  if (res.status !== 0) { failed.push(rel); console.log(out); }
}
console.log(failed.length ? `\n${failed.length} 本失敗: ${failed.join(', ')}` : '\nすべて成功');
process.exit(failed.length ? 1 : 0);
