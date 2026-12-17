import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePhases, substitutePhase, parseEnvLines } from "./plan.ts";
import { makeTail, renderPhaseSummary } from "./phase.ts";

test("parsePhases: whitespace/comma separated, deduped, in order", () => {
  assert.deepEqual(parsePhases("lint  test,unit\nlint"), ["lint", "test", "unit"]);
});
test("parsePhases: empty and invalid names are errors", () => {
  assert.throws(() => parsePhases("  "), /empty/);
  assert.throws(() => parsePhases("a;rm -rf /"), /invalid phase/);
  assert.throws(() => parsePhases("-x"), /invalid phase/);
});
test("substitutePhase replaces every {phase}", () => {
  assert.equal(substitutePhase("build/reports/{phase}/{phase}.xml", "unit"), "build/reports/unit/unit.xml");
  assert.equal(substitutePhase("a\nb", "x"), "a\nb");
});
test("parseEnvLines: KEY=VALUE, comments and blanks skipped, value keeps '='", () => {
  assert.deepEqual(parseEnvLines("# c\n\nA=1\nB=x=y\n"), { A: "1", B: "x=y" });
  assert.throws(() => parseEnvLines("nope"), /invalid env line/);
  assert.throws(() => parseEnvLines("1A=2"), /invalid env line/);
});
test("makeTail keeps only the last N lines, incl. an unterminated one", () => {
  const t = makeTail(3);
  t.push("a\nb\nc\nd\ne\n");
  t.push("f\ng");
  assert.deepEqual(t.lines(), ["e", "f", "g"]);
});
test("renderPhaseSummary: success is collapsed, failure is open and names the exit codes", () => {
  const ok = renderPhaseSummary({ phase: "unit", composeFile: "c.yaml", build: 0, run: 0, seconds: 3, tail: ["ok"], truncated: false });
  assert.match(ok, /`unit` — ✅ success/);
  assert.match(ok, /<details>/);
  const bad = renderPhaseSummary({ phase: "unit", composeFile: "c.yaml", build: 0, run: 2, seconds: 3, tail: ["FAIL"], truncated: true });
  assert.match(bad, /❌ failure/);
  assert.match(bad, /<details open>/);
  assert.match(bad, /❌ 2/);
  assert.match(bad, /truncated/);
  const skipped = renderPhaseSummary({ phase: "u", composeFile: "c.yaml", build: 1, run: null, seconds: 1, tail: [], truncated: false });
  assert.match(skipped, /⏭️ skipped/);
});
