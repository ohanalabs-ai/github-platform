import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { duplicateUnits, fromFiles, presentUnits, select, unitOf } from "./discover.ts";
import record, { exportArgsFor, inputsFor, parseExport, parsePlan, prepare, sourceOf, toResult, unitFromEnv } from "./plan.ts";
import changes, { aggregate, comment, expectedChange, holdsSecretRef, marker, modeCell, showValue, unitDetails } from "./report.ts";
import { HEADER, place, placeOf } from "./export.ts";
import { parse } from "./yaml.ts";
import { check } from "./document.ts";
import type { Unit, UnitResult } from "./types.ts";

const ROOT = "artifactkeeper";
const u = (scope: "internal" | "customers", unit: string): Unit => ({ scope, unit, file: `${ROOT}/${scope}/${unit}.yaml` });
const present = [u("customers", "planeo.dev"), u("customers", "ohanalabs.ai"), u("internal", "maven"), u("internal", "docker")];
const plan = (create: string[], update: { key: string; changes: string[] }[] = [], applicable = true) =>
  JSON.stringify({ create, update, unchanged: ["x"], not_in_document: ["a", "b", "c"], missing_secrets: [], errors: [], applicable, applied: false });
const res = (unit: Unit, stdout: string, desired: Record<string, unknown>[] = [], current: UnitResult["current"] = null, source: UnitResult["source"] = "live") =>
  toResult(unit, stdout, 0, source, desired, current);

function fakeCore() {
  const out: Record<string, string | number> = {};
  const summary: string[] = [];
  const failed: string[] = [];
  const core = {
    setOutput: (k: string, v: string | number) => { out[k] = v; },
    setFailed: (m: string) => { failed.push(m); },
    setSecret: () => {}, info: () => {}, notice: () => {}, warning: () => {}, error: () => {},
    summary: { addRaw(t: string) { summary.push(t); return { write: async () => undefined }; } },
  };
  return { core, out, summary, failed };
}
function withEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const old = { ...process.env };
  Object.assign(process.env, env);
  return fn().finally(() => { for (const k of Object.keys(env)) delete process.env[k]; Object.assign(process.env, old); });
}

// ── discover ─────────────────────────────────────────────────────────────────────────────────────────────────────

test("unitOf: only <root>/{internal,customers}/<name>.yaml|.yml are units", () => {
  assert.deepEqual(unitOf(`${ROOT}/customers/planeo.dev.yaml`, ROOT), u("customers", "planeo.dev"));
  assert.deepEqual(unitOf(`${ROOT}/internal/docker.yml`, ROOT), { scope: "internal", unit: "docker", file: `${ROOT}/internal/docker.yml` });
  assert.equal(unitOf(`${ROOT}/customers/planeo.dev.json`, ROOT), null, "JSON units are gone");
  assert.equal(unitOf(`${ROOT}/customers/x/planeo.dev.yaml`, ROOT), null);
  assert.equal(unitOf(`other/internal/docker.yaml`, ROOT), null);
});

test("select: changed files → their units, internal first, then customers", () => {
  const s = select([`${ROOT}/customers/planeo.dev.yaml`, `${ROOT}/internal/docker.yaml`, "README.md"], [], present, ROOT);
  assert.deepEqual(s.units, [u("internal", "docker"), u("customers", "planeo.dev")]);
  assert.equal(s.all, false);
});

test("select: no change list (dispatch) or a schema change → every unit", () => {
  assert.equal(select(null, [], present, ROOT).units.length, 4);
  const s = select([`${ROOT}/schema/notes.md`], [], present, ROOT);
  assert.equal(s.all, true);
  assert.equal(s.units.length, 4);
});

test("select: a deleted unit file is reported, never planned", () => {
  const s = select([`${ROOT}/internal/npm.yaml`], [`${ROOT}/internal/npm.yaml`], present, ROOT);
  assert.deepEqual(s.units, []);
  assert.deepEqual(s.deleted, [`${ROOT}/internal/npm.yaml`]);
});

test("fromFiles: a renamed file's old path counts as removed", () => {
  const r = fromFiles([
    { filename: `${ROOT}/internal/golang.yaml`, status: "renamed", previous_filename: `${ROOT}/internal/go.yaml` },
    { filename: `${ROOT}/internal/npm.yaml`, status: "removed" },
    { filename: `${ROOT}/internal/docker.yaml`, status: "modified" },
  ]);
  assert.deepEqual(r.changed, [`${ROOT}/internal/golang.yaml`, `${ROOT}/internal/docker.yaml`]);
  assert.deepEqual(r.removed.sort(), [`${ROOT}/internal/go.yaml`, `${ROOT}/internal/npm.yaml`]);
});

test("presentUnits + duplicateUnits: a unit as .yaml and .yml is flagged", () => {
  const root = mkdtempSync(join(tmpdir(), "ak-units-"));
  mkdirSync(join(root, "internal"));
  for (const n of ["docker.yaml", "docker.yml", "maven.yaml", "notes.md"]) writeFileSync(join(root, "internal", n), "schema_version: 1\n");
  const units = presentUnits(root);
  assert.deepEqual(units.map((x) => x.file.slice(root.length)), ["/internal/docker.yaml", "/internal/docker.yml", "/internal/maven.yaml"]);
  assert.deepEqual(duplicateUnits(units).map((f) => f.slice(root.length)), ["/internal/docker.yml"]);
});

test("the self-test's fixture units parse and pass offline validation (legacy → warning only)", () => {
  const base = new URL("../../../tests/artifactkeeper/artifactkeeper/", import.meta.url).pathname;
  for (const [scope, unit] of [["internal", "docker"], ["internal", "maven"], ["customers", "planeo.dev"], ["customers", "ohanalabs.ai"]] as const) {
    const file = join(base, scope, `${unit}.yaml`);
    const f = check(scope, unit, parse(readFileSync(file, "utf8"), file) as never);
    assert.deepEqual(f.filter((x) => x.level === "error"), [], `${scope}/${unit}`);
  }
});

// ── plan ─────────────────────────────────────────────────────────────────────────────────────────────────────────

test("parsePlan: the server's ConfigPlan, a {plan} wrapper, or null", () => {
  assert.deepEqual(parsePlan(plan(["k"]))?.create, ["k"]);
  assert.deepEqual(parsePlan(JSON.stringify({ plan: JSON.parse(plan([], [{ key: "k", changes: ["cache_ttl_seconds"] }])) }))?.update, [{ key: "k", changes: ["cache_ttl_seconds"] }]);
  assert.equal(parsePlan("Error: 401"), null);
  assert.equal(parsePlan(JSON.stringify({ create: [] })), null, "no `applicable` → not a plan");
});

test("toResult: no work, work, not applicable, no plan", () => {
  assert.equal(res(u("internal", "docker"), plan([])).has_work, false, "not_in_document is never work");
  assert.equal(res(u("internal", "docker"), plan(["docker-ghcr-io-remote"])).has_work, true);
  const na = toResult(u("internal", "docker"), JSON.stringify({ ...JSON.parse(plan(["k"])), applicable: false, errors: ["format cannot change"] }), 7, "live", [], null);
  assert.equal(na.applicable, false);
  assert.match(na.error, /format cannot change/);
  const none = toResult(u("internal", "docker"), "boom", 1, "live", [], null);
  assert.equal(none.applicable, false);
  assert.match(none.error, /exited 1 without a plan/);
});

test("exportArgsFor: only the keys the plan updates are exported", () => {
  assert.equal(exportArgsFor(parsePlan(plan(["new"])), "/t/e.json"), "", "a create-only plan needs no export");
  assert.deepEqual(JSON.parse(exportArgsFor(parsePlan(plan([], [{ key: "a", changes: ["x"] }, { key: "b", changes: ["y"] }])), "/t/e.json")),
    ["admin", "config", "export", "--repositories", "a,b", "-o", "/t/e.json"]);
  assert.equal(exportArgsFor(null, "/t/e.json"), "");
});

test("parseExport: a document or a bare array, by key", () => {
  assert.deepEqual(Object.keys(parseExport(JSON.stringify({ schema_version: 1, repositories: [{ key: "a" }, { key: "b" }] }))!), ["a", "b"]);
  assert.deepEqual(Object.keys(parseExport(JSON.stringify([{ key: "a" }]))!), ["a"]);
  assert.equal(parseExport("nope"), null);
  assert.equal(parseExport("{}"), null);
});

test("unitFromEnv: scope and unit are checked (they become file names)", () => {
  assert.deepEqual(unitFromEnv({ SCOPE: "internal", UNIT_NAME: "docker", UNIT_FILE: "f.yaml" }), { scope: "internal", unit: "docker", file: "f.yaml" });
  assert.throws(() => unitFromEnv({ SCOPE: "other", UNIT_NAME: "docker", UNIT_FILE: "f" }), /scope must be/);
  assert.throws(() => unitFromEnv({ SCOPE: "internal", UNIT_NAME: "../x", UNIT_FILE: "f" }), /unit must be/);
  assert.throws(() => unitFromEnv({ SCOPE: "internal", UNIT_NAME: "docker" }), /file is required/);
  assert.equal(sourceOf("", ""), "offline");
  assert.equal(sourceOf("https://k", ""), "live");
  assert.equal(sourceOf("https://k", "fx"), "fixtures", "fixtures win: the self-test never calls Keeper");
});

test("inputsFor: fixtures read <scope>/<unit>.plan.json and the optional .export.json; live reads ak's files", () => {
  const fx = mkdtempSync(join(tmpdir(), "ak-fx-"));
  mkdirSync(join(fx, "internal"));
  writeFileSync(join(fx, "internal", "docker.plan.json"), plan([], [{ key: "k", changes: ["description"] }]));
  writeFileSync(join(fx, "internal", "docker.export.json"), JSON.stringify({ repositories: [{ key: "k", description: "old" }] }));
  const i = inputsFor(u("internal", "docker"), { PLAN_FIXTURES_DIR: fx });
  assert.equal(i.source, "fixtures");
  assert.equal(i.current?.k.description, "old");
  assert.throws(() => inputsFor(u("internal", "maven"), { PLAN_FIXTURES_DIR: fx }), /no fixture plan/);
  writeFileSync(join(fx, "p.json"), plan(["n"]));
  const live = inputsFor(u("internal", "docker"), { PLAN_FILE: join(fx, "p.json"), EXIT_CODE: "0", EXPORT_EXIT_CODE: "1", EXPORT_FILE: join(fx, "internal", "docker.export.json") });
  assert.equal(live.source, "live");
  assert.equal(live.current, null, "a failed export is not used");
});

test("prepare → record: YAML unit → JSON document (own fields stripped) → result + fragment (fixtures)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ak-plan-"));
  const unitFile = join(dir, "docker.yaml");
  writeFileSync(unitFile, "schema_version: 1\nrepositories:\n  - key: docker-ghcr-io-remote\n    name: docker-ghcr-io-remote\n    renamed_from: ghcr-io-remote\n    format: docker\n    repo_type: remote\n    visibility: private\n    upstream_url: https://ghcr.io\n    description: new\n");
  const fx = join(dir, "fx");
  mkdirSync(join(fx, "internal"), { recursive: true });
  writeFileSync(join(fx, "internal", "docker.plan.json"), plan([], [{ key: "docker-ghcr-io-remote", changes: ["description"] }]));
  writeFileSync(join(fx, "internal", "docker.export.json"), JSON.stringify({ repositories: [{ key: "docker-ghcr-io-remote", description: "old" }] }));
  const p = fakeCore();
  await withEnv({ SCOPE: "internal", UNIT_NAME: "docker", UNIT_FILE: unitFile, PLAN_FIXTURES_DIR: fx, RUNNER_TEMP: dir }, () => prepare(p as never));
  assert.deepEqual(p.failed, []);
  assert.equal(p.out.mode, "fixtures");
  const doc = JSON.parse(readFileSync(String(p.out.document), "utf8"));
  assert.equal(doc.repositories[0].renamed_from, undefined);
  assert.deepEqual(JSON.parse(String(p.out["plan-args"])), ["admin", "config", "plan", p.out.document]);
  const r = fakeCore();
  await withEnv({ SCOPE: "internal", UNIT_NAME: "docker", UNIT_FILE: unitFile, PLAN_FIXTURES_DIR: fx, DOCUMENT: String(p.out.document), OUT_DIR: join(dir, "out") }, () => record(r as never));
  assert.deepEqual(r.failed, []);
  assert.equal(r.out["has-work"], "true");
  const result = JSON.parse(readFileSync(join(dir, "out", "internal__docker.json"), "utf8")) as UnitResult;
  assert.equal(result.source, "fixtures");
  assert.match(readFileSync(join(dir, "out", "internal__docker.md"), "utf8"), /`description`: `old` → `new`/);
});

test("prepare: live without a token fails before anything runs", async () => {
  const p = fakeCore();
  await withEnv({ SCOPE: "internal", UNIT_NAME: "docker", UNIT_FILE: "x.yaml", AK_URL: "https://k.example", TOKEN_SET: "false" }, () => prepare(p as never));
  assert.match(p.failed[0], /token is empty/);
});

// ── report ───────────────────────────────────────────────────────────────────────────────────────────────────────

test("aggregate: units with no work are dropped from the apply matrix, per scope", () => {
  const results = [
    res(u("internal", "docker"), plan(["docker-ghcr-io-remote"])),
    res(u("internal", "maven"), plan([])),
    res(u("customers", "planeo.dev"), plan([], [{ key: "docker-planeo-dev-local", changes: ["description"] }])),
    res(u("customers", "ohanalabs.ai"), plan([])),
  ];
  const internal = aggregate(results, "internal");
  assert.deepEqual(internal.work, [u("internal", "docker")]);
  assert.deepEqual(internal.noop, [u("internal", "maven")]);
  const customers = aggregate(results, "customers");
  assert.deepEqual(customers.work, [u("customers", "planeo.dev")]);
  assert.deepEqual(customers.noop, [u("customers", "ohanalabs.ai")]);
  assert.equal(customers.failed.length, 0);
});

test("verdict cells: create, change, no change, not applicable, simulated", () => {
  assert.equal(expectedChange(res(u("internal", "docker"), plan(["a", "b"], [{ key: "c", changes: ["x"] }]))), "🆕 2 to create · ✏️ 1 to change · 1 unchanged");
  assert.equal(expectedChange(res(u("internal", "docker"), plan([]))), "📝 no change (1 unchanged)");
  const na = toResult(u("internal", "docker"), JSON.stringify({ ...JSON.parse(plan(["k"])), applicable: false, errors: ["bad"] }), 7, "live", [], null);
  assert.equal(expectedChange(na), "❌ not applicable: bad");
  assert.equal(modeCell(res(u("internal", "docker"), plan(["a"]), [], null, "fixtures"), "plan"), "🧪 simulated (fixtures)");
  assert.equal(modeCell(res(u("internal", "docker"), plan([])), "apply"), "⏭️ left out (no work)");
});

test("the comment: addons-style title, table, details per unit, footer marker", () => {
  const desired = [
    { key: "docker-ghcr-io-remote", format: "docker", repo_type: "remote", upstream_url: "https://ghcr.io" },
    { key: "docker-planeo-dev-virtual", format: "docker", repo_type: "virtual", members: [{ key: "docker-ghcr-io-remote", priority: 1 }] },
    { key: "docker-docker-io-remote", format: "docker", repo_type: "remote", upstream_url: "https://registry-1.docker.io", cache_ttl_seconds: 600 },
  ];
  const a = aggregate([
    res(u("internal", "docker"), JSON.stringify({ ...JSON.parse(plan(["docker-ghcr-io-remote", "docker-planeo-dev-virtual"], [{ key: "docker-docker-io-remote", changes: ["cache_ttl_seconds", "upstream_auth"] }])), missing_secrets: ["S1"] }),
      desired, { "docker-docker-io-remote": { key: "docker-docker-io-remote", cache_ttl_seconds: 300, upstream_auth: { secret_ref: "store:x" } } }),
    res(u("internal", "maven"), plan([])),
  ], "internal");
  const c = comment("internal", a, "plan", "https://example.invalid/run/1");
  assert.match(c, /^## 📦 Artifact Keeper plan: `internal` — 2 unit\(s\)/);
  assert.match(c, /\| Unit \| file \| repositories \| \*\*expected change\*\* \(create · update · unchanged\) \| plan \| run \|/);
  assert.match(c, /\| `docker` \| `artifactkeeper\/internal\/docker.yaml` \| 3 \(2 remote · 1 virtual\) \| 🆕 2 to create · ✏️ 1 to change · 1 unchanged \| 📋 planned — applies when this merges \| \[run\]\(https:\/\/example.invalid\/run\/1\) \|/);
  assert.match(c, /<details><summary>📦 <code>docker<\/code> — plan<\/summary>/);
  assert.match(c, /- 🆕 `docker-ghcr-io-remote` — docker · remote · upstream `https:\/\/ghcr.io`/);
  assert.match(c, /- 🆕 `docker-planeo-dev-virtual` — docker · virtual · members `docker-ghcr-io-remote` \(1\)/);
  assert.match(c, /`cache_ttl_seconds`: `300` → `600`/);
  assert.match(c, /`upstream_auth`: 🔒 .*→ _\(default\)_/);
  assert.doesNotMatch(c, /store:x/, "a secret reference is never printed");
  assert.match(c, /\*\*🔑 missing secrets\*\*: `S1`/);
  assert.match(c, /\*\*not in this document\*\* \(3;/);
  assert.match(c, /📝 no change/);
  assert.ok(c.trimEnd().endsWith(marker("internal")));
  assert.equal(marker("customers"), "<!-- artifact-keeper-customers -->");
});

test("details without exported values list the changed field names only", () => {
  const d = unitDetails(res(u("internal", "docker"), plan([], [{ key: "k", changes: ["description"] }]), [{ key: "k", description: "x" }], null));
  assert.match(d, /current values were not exported/);
  assert.match(d, /  - `description`$/m);
});

test("secret references are detected wherever they sit", () => {
  assert.ok(holdsSecretRef({ secret_ref: "x" }));
  assert.ok(holdsSecretRef([{ a: { secret_ref: "x" } }]));
  assert.ok(holdsSecretRef("secret_ref:store/x"));
  assert.ok(!holdsSecretRef({ a: "plain" }));
  assert.equal(showValue("upstream_url_credentials", "anything", "-"), "🔒 _(secret reference — not shown)_");
  assert.equal(showValue("description", "a|b`c", "-"), "`a|b'c`");
  assert.equal(showValue("description", undefined, "_(default)_"), "_(default)_");
});

test("changes: reads the results, outputs the matrix, summary carries the marker, no comment when off", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ak-changes-"));
  const w = (r: UnitResult) => writeFileSync(join(dir, `${r.unit.scope}__${r.unit.unit}.json`), JSON.stringify(r));
  w(res(u("internal", "docker"), plan(["a"])));
  w(res(u("internal", "maven"), plan([])));
  w(res(u("customers", "planeo.dev"), plan(["b"])));
  writeFileSync(join(dir, "internal__docker.md"), "fragment");
  const f = fakeCore();
  await withEnv({ SCOPE: "internal", MODE: "apply", RESULTS_DIR: dir, COMMENT: "false", RUN_URL: "https://r" }, () => changes({ ...f, context: {} } as never));
  assert.deepEqual(f.failed, []);
  assert.deepEqual(JSON.parse(String(f.out.matrix)), [u("internal", "docker")]);
  assert.equal(f.out["has-work"], "true");
  assert.match(f.summary.join(""), /<!-- artifact-keeper-internal -->/);
});

// ── ops export ──────────────────────────────────────────────────────────────────────────────────────────────────

const exported = {
  "docker-ghcr-io-remote": { key: "docker-ghcr-io-remote", name: "docker-ghcr-io-remote", format: "docker", repo_type: "remote", visibility: "private", upstream_url: "https://ghcr.io" },
  "ghcr-io-remote": { key: "ghcr-io-remote", name: "ghcr-io-remote", format: "docker", repo_type: "remote", visibility: "private", upstream_url: "https://ghcr.io" },
  "docker-planeo-dev-local": { key: "docker-planeo-dev-local", name: "docker-planeo-dev-local", format: "docker", repo_type: "local", visibility: "private" },
  "maven-ohanalabs-ai-virtual": { key: "maven-ohanalabs-ai-virtual", name: "maven-ohanalabs-ai-virtual", format: "maven", repo_type: "virtual", visibility: "private", members: [{ key: "maven-apache-org-remote", priority: 1 }] },
  "npm-us-acme-co-local": { key: "npm-us-acme-co-local", name: "npm-us-acme-co-local", format: "npm", repo_type: "local", visibility: "private" },
  "planeo-platform": { key: "planeo-platform", name: "planeo-platform", format: "docker", repo_type: "local", visibility: "private" },
};

test("placeOf: remotes by format, locals and virtuals by the key's domain, the rest unplaced", () => {
  assert.deepEqual(placeOf(exported["ghcr-io-remote"], []), { scope: "internal", unit: "docker" });
  assert.deepEqual(placeOf(exported["docker-planeo-dev-local"], []), { scope: "customers", unit: "planeo.dev" });
  assert.match((placeOf(exported["npm-us-acme-co-local"], []) as { reason: string }).reason, /ambiguous/);
  assert.deepEqual(placeOf(exported["npm-us-acme-co-local"], ["us-acme.co"]), { scope: "customers", unit: "us-acme.co" });
  assert.match((placeOf(exported["planeo-platform"], []) as { reason: string }).reason, /customer cannot be read/);
});

test("place: unit files, legacy only for naming findings, unplaced listed", () => {
  const p = place(exported as never, []);
  assert.deepEqual(Object.keys(p.files).sort(), ["customers/ohanalabs.ai.yaml", "customers/planeo.dev.yaml", "internal/docker.yaml"]);
  const docker = p.files["internal/docker.yaml"].repositories;
  assert.equal(docker.find((r) => r.key === "ghcr-io-remote")?.naming, "legacy");
  assert.equal(docker.find((r) => r.key === "docker-ghcr-io-remote")?.naming, undefined);
  assert.deepEqual(p.unplaced.map((x) => x.key).sort(), ["npm-us-acme-co-local", "planeo-platform"]);
  assert.deepEqual(p.findings.filter((f) => f.level === "error"), []);
});

test("place: a non-naming error is not hidden behind legacy", () => {
  const p = place({ "docker-ghcr-io-remote": { ...exported["docker-ghcr-io-remote"], brand_new_field: 1 } } as never, []);
  assert.equal(p.files["internal/docker.yaml"].repositories[0].naming, undefined);
  assert.match(p.findings[0].message, /unknown field `brand_new_field`/);
});

test("export files round-trip through the strict parser and re-validate clean", async () => {
  const { default: run } = await import("./export.ts");
  const dir = mkdtempSync(join(tmpdir(), "ak-export-"));
  const file = join(dir, "export.json");
  writeFileSync(file, JSON.stringify({ schema_version: 1, exported_at: "2026-12-25T00:00:00Z", repositories: Object.values(exported) }));
  const f = fakeCore();
  await withEnv({ EXPORT_FILE: file, OUT_DIR: join(dir, "artifactkeeper"), LIVE: "false" }, () => run(f as never));
  assert.deepEqual(f.failed, []);
  assert.equal(f.out.unplaced, 2);
  const written = JSON.parse(String(f.out.files)) as string[];
  assert.equal(written.length, 3);
  const p = place(exported as never, []);
  for (const w of written) {
    const text = readFileSync(w, "utf8");
    assert.ok(text.startsWith(HEADER));
    const rel = w.slice(join(dir, "artifactkeeper").length + 1);
    assert.deepEqual(parse(text, w), p.files[rel], rel);
    const [scope, name] = [rel.split("/")[0], rel.split("/")[1].replace(/\.yaml$/, "")];
    assert.deepEqual(check(scope as never, name, parse(text, w) as never).filter((x) => x.level === "error"), [], rel);
  }
  assert.ok(existsSync(join(dir, "artifactkeeper", "internal", "docker.yaml")));
  assert.match(f.summary.join(""), /to place by hand/);
});
