# 検知ルールセット(public/packs/rally/ruleset.json)

ラリーの検知ルールを**データとして**記述したもの: ゾーン種別(SSエリア内=`special` / SSエリア外=`outside`)、
しきい値、段階昇格、重大度、日本語ラベル。実行コードは含まない。

ゾーンは2値だけ。`liaison`(区間別の制限速度を持つリエゾン区間)は廃止した(`design-constraints.md` 条件5)。

## 現在の使われ方(重要)

`ruleset.json` は検知の**実行経路には入っていない**。管制コンソールで実際に動くのは `public/js/detect.js` で、
しきい値は同ファイルの `DETECTION_RULES` に直書きされている。`ruleset.json` を読むのは
`harness/detect.mjs` だけで、JS 参照エンジン(`harness/lib/detect-reference.mjs`)で評価し、
golden シナリオ(`harness/vectors/detect-scenarios.json`)と照合する。
コース登録(`public/lib/course-builder.js`)はもう読まない(ゾーン語彙のパック層バリデーションは廃止)。

したがって、しきい値やルールを変えるときは次の3か所を手で揃える(機械的に突き合わせるテストは無い)。

1. `public/js/detect.js` の `DETECTION_RULES` と判定ロジック(実際に動く)
2. `public/packs/rally/ruleset.json`(と golden シナリオ)
3. `mockup/js/sim-engine-after.js`(回帰テストのオラクル)

仕様の正は `rally-mvp.md` 5.3 の表。

## ルール

| id | プリミティブ | 内容 |
|---|---|---|
| `stop` | `thresholdHold` | 速度 < 5km/h が継続。`special`: 30秒=warn → 60秒=warnStrong → 120秒=critical(`ok` / `sos` 受信で抑止)。`outside`: 30秒=info → 180秒=warn |
| `speeding` | `speedOver` | `outside` で 60km/h 以上(`cmp:"ge"`、`thresholdKph:60`)が10秒継続 → warn。証跡(しきい値・最高速・継続秒)付き。`special` は対象外。区間別の制限速度は無い |
| `commLost` | `commLost` | 最終受信から 60秒=info、180秒=warn |
| `sos` | `eventAlert` | SOS 受信で即 criticalBlink |
| `ok` | `eventAlert` | OK 受信で info。`stop` を抑止 |

プリミティブの意味と `rally-mvp.md` 5.3 の各行との対応は、末尾の「対応表」。

実装 `detect.js` ではさらに、コース未登録(SSエリアが無い)のときは車両の `zone` を「コース未登録」とし、
速度超過は判定しない(SS内外が分からないため)。`ruleset.json` と参照エンジンは常にゾーンが分かる前提で、
この分岐は持たない。

## track-model の検証

SSエリア(`kind:"special"`、Polygon)が1件以上必須、地点(`kind:"poi"`、Point)は任意、という構造の検査は
`public/js/geo.js` の `validateTrackModel` と `public/api/lib/track_model.php`(二重実装、共有ベクタで一致検査)が担う。
`course-builder.js` の `validate` はこれに、自己交差・面積(0.01km² 以上)・id の一意の検査を足す。
`ruleset.json` は track-model の検証には関わらない。

## 表示の設計制約との関係

区間別の制限速度をやめ、「SSエリア外で 60km/h 以上が10秒継続」の絶対基準にした(`speeding` の `inZones:["outside"]`)。
`stop` の旧 `liaison` 分岐は `outside` に置き換えた(30秒=info → 180秒=warn)。

## テスト

`node harness/detect.mjs` — 停止の段階昇格 / OK での抑止 / SSエリア外の停止(info→warn) / 速度超過+証跡 /
速度超過の境界(59km/h は出ない・60km/h は10秒で出る) / SSエリア内での除外 / 通信途絶 / SOS の
シナリオ(`detect-scenarios.json`)。

## 対応表 — rally-mvp 5.3 の各ルールとプリミティブ

`rally-mvp.md` 5.3 の13ルールを、検知の部品(プリミティブ)の組み合わせとして書き下したもの。
`ruleset.json` では `thresholdHold` / `speedOver` / `commLost` / `eventAlert` の4つがルールの種類になり、
段階昇格・ゾーン分岐・抑止は各ルールの属性(`stages` / `zones`・`inZones` / `suppressedBy`・`suppresses`)として表す。

| プリミティブ | 意味 |
|---|---|
| `thresholdHold(field, cmp, value, holdSec)` | 値がしきい値条件を継続秒満たす |
| `stagedEscalation(base, [{afterSec, level}])` | 継続時間で重大度を段階昇格 |
| `suppressOnEvent(target, [event], action)` | 指定イベント受信で既存アラートを抑止/格下げ |
| `zonePredicate(kind)` | 現在ゾーン種別(special / outside)で分岐/対象化 |
| `commLost(sinceSec)` | 最終受信からの経過 |
| `speedOver(cmp, thresholdKph, holdSec)` | 対象ゾーンで絶対しきい値以上が継続。出力に証跡(しきい値/最高速/継続秒)を付す |
| `timeDomain(mode)` | fix時刻/受信時刻の規約(横断) |
| `eventAlert(event, level)` | 受信イベントが直接アラートを上げる(SOS 等)。`suppressOnEvent` は既存アラートの格下げ専用なので別に必要 |

| # | ルール(rally-mvp 5.3) | しきい値 | プリミティブ合成 | 期待 level | 対応シナリオ |
|---|---|---|---|---|---|
| 1 | 停止検知 | 速度<5km/h が30秒 | `thresholdHold(spd,'<',5,30)` | — | stop_ss_escalation |
| 2 | SS内停止(初期) | 停止 ∧ SSエリア内 | `zonePredicate(special)` ∧ #1 | warn(黄) | stop_ss_escalation |
| 3 | SS内停止(継続) | 60秒 | `stagedEscalation(#2, [{60, warnStrong}])` | warnStrong | stop_ss_escalation |
| 4 | SS内停止(無応答) | 120秒 ∧ OK/SOS無 | `stagedEscalation(#2,[{120,critical}])` ∧ `suppressOnEvent(#4,[ok,sos],cancel)` | critical(赤) | stop_ss_escalation |
| 5 | 停止解除 | 速度≥5復帰 | `thresholdHold` の継続解除(内在) | 解除 | — |
| 6 | OK受信 | OK発報 | `suppressOnEvent(stop,[ok],downgrade→info)` | info(緑) | stop_ss_ok_downgrade |
| 7 | SOS受信 | SOS発報(即時) | `eventAlert(sos, criticalBlink)` | criticalBlink | sos_immediate |
| 8 | 速度超過 | SSエリア外で60km/h以上が10秒 | `zonePredicate(outside)` ∧ `speedOver(ge,60,10)`(+証跡) | warn(橙) | speeding_outside, speeding_boundary_59, speeding_boundary_60 |
| 9 | 速度超過対象外 | SSエリア内 | `zonePredicate` で special を評価対象外 | — | speeding_ss_excluded |
| 10 | SSエリア外の停止 | 停止180秒未満 | `zonePredicate(outside)` ∧ #1 → info | info | outside_stop_info |
| 11 | SSエリア外の停止(長) | 180秒以上 | `stagedEscalation(#10,[{180,warn}])` | warn | stop_outside_warn |
| 12 | 通信途絶 | 最終受信60秒 | `commLost(60)` | info(灰) | comm_lost |
| 13 | 通信途絶(長) | 180秒 | `stagedEscalation(commLost,[{180,warn}])` | warn | comm_lost |

「対応シナリオ」は `harness/vectors/detect-scenarios.json` の id で、`node harness/detect.mjs` が検証する。
