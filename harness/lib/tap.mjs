// harness/lib/tap.mjs — 最小テストレポータ(pass/fail を集計し、done() で結果を返す)
export function makeReport(name) {
  let pass = 0, fail = 0;
  const failures = [];
  return {
    ok(cond, msg) { if (cond) pass++; else { fail++; failures.push(msg); } return cond; },
    eq(got, want, msg) {
      const c = JSON.stringify(got) === JSON.stringify(want);
      return this.ok(c, c ? msg : `${msg} — got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
    },
    note(msg) { console.log('  · ' + msg); },
    done() {
      console.log(`\n[${name}] ${pass} passed, ${fail} failed`);
      if (fail) { console.log('  FAILURES:'); failures.forEach(f => console.log('    ✗ ' + f)); }
      return { pass, fail, ok: fail === 0 };
    }
  };
}
