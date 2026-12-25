import { test } from "node:test";
import assert from "node:assert/strict";
import { fromFiles, select, unitOf } from "./discover.ts";
import { parsePlan, toResult, unitMarkdown } from "./plan.ts";
import { aggregate, comment, marker } from "./aggregate.ts";
import { akEnv, parseArgs } from "./run.ts";
import { PINS, DEFAULT_VERSION, assetUrl, runnerArch } from "./install.ts";
import type { Unit } from "./types.ts";

const ROOT = "artifactkeeper";
const u = (scope: "internal" | "customers", unit: string): Unit => ({ scope, unit, file: `${ROOT}/${scope}/${unit}.json` });
const present = [u("customers", "planeo.dev"), u("customers", "ohanalabs.ai"), u("internal", "maven"), u("internal", "docker")];
const plan = (create: string[], update: { key: string; changes: string[] }[] = [], applicable = true) =>
  JSON.stringify({ create, update, unchanged: ["x"], not_in_document: ["a", "b", "c"], missing_secrets: [], errors: [], applicable, applied: false });

test("unitOf: only <root>/{internal,customers}/<name>.json are units", () => {
  assert.deepEqual(unitOf(`${ROOT}/customers/planeo.dev.json`, ROOT), u("customers", "planeo.dev"));
  assert.equal(unitOf(`${ROOT}/customers/x/planeo.dev.json`, ROOT), null);
  assert.equal(unitOf(`${ROOT}/state/planeo.dev.json`, ROOT), null);
  assert.equal(unitOf(`other/internal/docker.json`, ROOT), null);
});

test("select: changed files → their units, internal first, then customers", () => {
  const s = select([`${ROOT}/customers/planeo.dev.json`, `${ROOT}/internal/docker.json`, "README.md"], [], present, ROOT);
  assert.deepEqual(s.units, [u("internal", "docker"), u("customers", "planeo.dev")]);
  assert.equal(s.all, false);
});

test("select: no change list (dispatch) or a schema change → every unit", () => {
  assert.equal(select(null, [], present, ROOT).units.length, 4);
  const s = select([`${ROOT}/schema/artifactkeeper.schema.json`], [], present, ROOT);
  assert.equal(s.all, true);
  assert.equal(s.units.length, 4);
});

test("select: a deleted unit file is reported, never planned", () => {
  const s = select([`${ROOT}/internal/npm.json`], [`${ROOT}/internal/npm.json`], present, ROOT);
  assert.deepEqual(s.units, []);
  assert.deepEqual(s.deleted, [`${ROOT}/internal/npm.json`]);
});

test("fromFiles: a renamed file's old path counts as removed", () => {
  const r = fromFiles([
    { filename: `${ROOT}/internal/golang.json`, status: "renamed", previous_filename: `${ROOT}/internal/go.json` },
    { filename: `${ROOT}/internal/npm.json`, status: "removed" },
    { filename: `${ROOT}/internal/docker.json`, status: "modified" },
  ]);
  assert.deepEqual(r.changed, [`${ROOT}/internal/golang.json`, `${ROOT}/internal/docker.json`]);
  assert.deepEqual(r.removed.sort(), [`${ROOT}/internal/go.json`, `${ROOT}/internal/npm.json`]);
});

test("parsePlan: the server's ConfigPlan, a {plan} wrapper, or null", () => {
  assert.deepEqual(parsePlan(plan(["k"]))?.create, ["k"]);
  assert.deepEqual(parsePlan(JSON.stringify({ plan: JSON.parse(plan([], [{ key: "k", changes: ["cache_ttl_seconds"] }])) }))?.update, [{ key: "k", changes: ["cache_ttl_seconds"] }]);
  assert.equal(parsePlan("Error: 401"), null);
  assert.equal(parsePlan(JSON.stringify({ create: [] })), null, "no `applicable` → not a plan");
});

test("toResult: no work, work, not applicable, no plan", () => {
  assert.equal(toResult(u("internal", "docker"), plan([]), 0).has_work, false, "not_in_document is never work");
  assert.equal(toResult(u("internal", "docker"), plan(["docker-ghcr-io-remote"]), 0).has_work, true);
  const na = toResult(u("internal", "docker"), JSON.stringify({ ...JSON.parse(plan(["k"])), applicable: false, errors: ["format cannot change"] }), 7);
  assert.equal(na.applicable, false);
  assert.match(na.error, /format cannot change/);
  const none = toResult(u("internal", "docker"), "boom", 1);
  assert.equal(none.applicable, false);
  assert.match(none.error, /exited 1 without a plan/);
});

test("aggregate: units with no work are dropped from the apply matrix, per scope", () => {
  const results = [
    toResult(u("internal", "docker"), plan(["docker-ghcr-io-remote"]), 0),
    toResult(u("internal", "maven"), plan([]), 0),
    toResult(u("customers", "planeo.dev"), plan([], [{ key: "docker-planeo-dev-local", changes: ["description"] }]), 0),
    toResult(u("customers", "ohanalabs.ai"), plan([]), 0),
  ];
  const internal = aggregate(results, "internal");
  assert.deepEqual(internal.work, [u("internal", "docker")]);
  assert.deepEqual(internal.noop, [u("internal", "maven")]);
  const customers = aggregate(results, "customers");
  assert.deepEqual(customers.work, [u("customers", "planeo.dev")]);
  assert.deepEqual(customers.noop, [u("customers", "ohanalabs.ai")]);
  assert.equal(customers.failed.length, 0);
});

test("comment: starts with the scope's sticky marker and lists every unit", () => {
  const a = aggregate([toResult(u("internal", "docker"), plan(["docker-ghcr-io-remote"]), 0), toResult(u("internal", "maven"), plan([]), 0)], "internal");
  const c = comment("internal", a, "plan", "https://example.invalid/run/1");
  assert.ok(c.startsWith(marker("internal")));
  assert.match(c, /1 unit\(s\) with work/);
  assert.match(c, /`\+` create `docker-ghcr-io-remote`/);
  assert.match(c, /No work: this unit is left out of the apply/);
  assert.match(unitMarkdown(a.results[0]), /1 to create, 0 to change/);
});

test("run: args are a JSON array of strings; the env never prompts and carries url + token", () => {
  assert.deepEqual(parseArgs('["admin","config","plan","d.json"]'), ["admin", "config", "plan", "d.json"]);
  assert.throws(() => parseArgs("admin config plan"), /JSON array/);
  assert.throws(() => parseArgs("[]"), /non-empty/);
  assert.throws(() => parseArgs("[1]"), /strings/);
  const env = akEnv({ PATH: "/bin", INPUT_TOKEN: "leak" }, "https://k.example", "t0k", "json");
  assert.equal(env.AK_NO_INPUT, "1");
  assert.equal(env.AK_INSTANCE, "https://k.example");
  assert.equal(env.AK_TOKEN, "t0k");
  assert.equal(env.AK_FORMAT, "json");
  assert.equal(env.INPUT_TOKEN, undefined, "the action's raw inputs are not forwarded");
});

test("install: the default version is pinned for both runner arches", () => {
  assert.match(PINS[DEFAULT_VERSION].amd64, /^[0-9a-f]{64}$/);
  assert.match(PINS[DEFAULT_VERSION].arm64, /^[0-9a-f]{64}$/);
  assert.equal(assetUrl("1.12.0", "amd64"), "https://github.com/artifact-keeper/artifact-keeper-cli/releases/download/v1.12.0/ak-linux-amd64");
  assert.equal(runnerArch("x64"), "amd64");
  assert.equal(runnerArch("ia32"), "");
});
