// harness/lib/detect-reference.mjs
// ルールセット(public/packs/rally/ruleset.json)を評価する JS 参照エンジン(テスト用。実運用の検知は public/js/detect.js)。
// ルールセット(rally-pack, データ)を samples/events に評価し、atT で active なアラートを返す。
// 純関数・決定的(毎回 0..atT を再評価)。harness/detect.mjs が golden シナリオと照合する。
//
// プリミティブ:
//  thresholdHold … 値が条件を継続。継続秒で stagedEscalation(zone 別)。suppressedBy で抑止。
//  speedOver     … 指定ゾーン(SSエリア外)で絶対しきい値以上が継続(証跡: しきい値/最高速/継続秒)。区間別制限速度は無い。
//  commLost      … 最終サンプルからの経過で stagedEscalation。
//  eventAlert    … イベント受信で直接アラート(suppresses で他ルールを抑止)。

export function evaluate(ruleset, samples, events, atT) {
  const alerts = [];
  const upto = samples.filter((s) => s.t <= atT);
  const cur = upto.length ? upto[upto.length - 1] : null;
  const evUpto = events.filter((e) => e.t <= atT);

  for (const rule of ruleset.rules) {
    switch (rule.primitive) {
      case 'thresholdHold': {
        if (!cur) break;
        const field = rule.field === 'speedKph' ? 'spdKph' : rule.field;
        const holds = (s) => compare(rule.cmp, s[field], rule.value);
        if (!holds(cur)) break;
        let i = upto.length - 1;
        while (i > 0 && holds(upto[i - 1])) i--;
        const start = upto[i].t;
        const dur = atT - start;
        const zone = rule.zones[cur.kind];
        if (!zone) break;
        const stage = topStage(zone.stages, dur);
        if (!stage) break;
        const suppressed = (zone.suppressedBy || []).length > 0 &&
          evUpto.some((e) => zone.suppressedBy.includes(e.kind) && e.t >= start);
        if (suppressed) break; // 抑止(格下げは eventAlert 側が出す)
        alerts.push({ type: rule.id, level: stage.level, atSec: atT });
        break;
      }
      case 'speedOver': {
        if (!cur || !rule.inZones.includes(cur.kind)) break;
        const over = (s) => s.spdKph != null && rule.inZones.includes(s.kind) && compare(rule.cmp, s.spdKph, rule.thresholdKph);
        if (!over(cur)) break;
        let i = upto.length - 1;
        while (i > 0 && over(upto[i - 1])) i--;
        const dur = atT - upto[i].t;
        if (dur < rule.holdSec) break;
        const maxKph = Math.max(...upto.slice(i).map((s) => s.spdKph));
        const a = { type: rule.id, level: rule.level, atSec: atT };
        if (rule.evidence) a.evidence = { thresholdKph: rule.thresholdKph, maxKph, overSec: dur };
        alerts.push(a);
        break;
      }
      case 'commLost': {
        if (!cur) break;
        const stage = topStage(rule.stages, atT - cur.t);
        if (stage) alerts.push({ type: rule.id, level: stage.level, atSec: atT });
        break;
      }
      case 'eventAlert': {
        if (evUpto.some((e) => e.kind === rule.event)) {
          alerts.push({ type: rule.id, level: rule.level, atSec: atT });
        }
        break;
      }
      default:
        break;
    }
  }
  return alerts;
}

function compare(op, a, b) {
  return op === 'lt' ? a < b : op === 'gt' ? a > b : op === 'le' ? a <= b : op === 'ge' ? a >= b : a === b;
}
function topStage(stages, dur) {
  let best = null;
  for (const s of stages) if (dur >= s.minSec && (!best || s.minSec > best.minSec)) best = s;
  return best;
}

// speedSeriesKph(区分定速)を 0..lastSampleT の 1Hz サンプルへ展開する共通ヘルパ。
export function expandSamples(scn) {
  const last = scn.lastSampleT != null ? scn.lastSampleT : Math.max(...scn.speedSeriesKph.map((s) => s.toSec));
  const spdAt = (t) => {
    const seg = scn.speedSeriesKph.find((s) => t >= s.fromSec && t < s.toSec) ||
      scn.speedSeriesKph[scn.speedSeriesKph.length - 1];
    return seg.spd;
  };
  const out = [];
  for (let t = 0; t <= last; t++) out.push({ t, spdKph: spdAt(t), kind: scn.kind });
  return out;
}
