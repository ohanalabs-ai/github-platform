// node --test actions/helm/chart/*.test.ts (Node 24 strips the types natively)
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chartImageBase, chartRepository, chartVersionFor, commentMarker, ident, isSemver, metaCommentBody, modeFor, namespaceFor,
  ociTag, packageUrl, parseChartYaml, parsePushOutput, prPackage, shaIdent, withPrerelease,
} from "./lib.ts";
import { renderedKinds, valuesArgs } from "./package.ts";
import { PINS, VERSIONS } from "../../kubernetes/manifest-check/install.ts";

const SHA = "fb2ccd1a0e0c1b2d3e4f5a6b7c8d9e0f1a2b3c4d";

test("SemVer: valid and invalid versions", () => {
  for (const v of ["0.19.1", "1.0.0-rc.1", "0.19.1-pr.12.fb2ccd1", "0.19.1-planeo-main.g012345a", "1.2.3+meta.1"]) assert.ok(isSemver(v), v);
  for (const v of ["v0.19.1", "0.19", "01.2.3", "1.2.3-01", "1.2.3-pr..1", "1.2.3-"]) assert.ok(!isSemver(v), v);
});

test("identifiers: branch names are slugged; an all-digit sha7 with a leading zero gets a g prefix", () => {
  assert.equal(ident("planeo/main"), "planeo-main");
  assert.equal(ident("feature/ADR-0011/real_runner"), "feature-ADR-0011-real-runner");
  assert.equal(ident("release/1.2"), "release-1-2");
  assert.equal(ident("0123"), "g0123");
  assert.equal(ident("123"), "123");
  assert.throws(() => ident("///"), /no SemVer identifier/);
  assert.equal(shaIdent(SHA), "fb2ccd1");
  assert.equal(shaIdent("0123456789abcdef0123456789abcdef01234567"), "g0123456");
  assert.equal(shaIdent("1234567aaaa"), "1234567");
  assert.throws(() => shaIdent("not-a-sha"), /not a git commit sha/);
});

test("pre-release joins with '-' or, when the chart version already has one, with '.'; build metadata is refused", () => {
  assert.equal(withPrerelease("0.19.1", ["pr", "3", "abc1234"]), "0.19.1-pr.3.abc1234");
  assert.equal(withPrerelease("1.0.0-rc.1", ["pr", "3", "abc1234"]), "1.0.0-rc.1.pr.3.abc1234");
  assert.throws(() => withPrerelease("1.0.0+x", ["a"]), /build metadata/);
});

test("versions per event: PR, branch, release", () => {
  assert.equal(chartVersionFor({ mode: "pr", base: "0.19.1", sha: SHA, pr: 4 }), "0.19.1-pr.4.fb2ccd1");
  assert.equal(chartVersionFor({ mode: "ref", base: "0.19.1", sha: SHA, branch: "main" }), "0.19.1-main.fb2ccd1");
  assert.equal(chartVersionFor({ mode: "ref", base: "0.19.1", sha: SHA, branch: "planeo/main" }), "0.19.1-planeo-main.fb2ccd1");
  assert.equal(chartVersionFor({ mode: "release", base: "0.19.1", sha: SHA, tag: "v0.19.1" }), "0.19.1");
  assert.equal(chartVersionFor({ mode: "release", base: "0.19.1", sha: SHA, tag: "0.19.1" }), "0.19.1");
  assert.equal(chartVersionFor({ mode: "release", base: "0.19.1", sha: SHA, tag: "chart-0.19.1", tagPrefix: "chart-" }), "0.19.1");
  assert.throws(() => chartVersionFor({ mode: "release", base: "0.19.1", sha: SHA, tag: "v0.20.0" }), /does not release chart version 0.19.1/);
  assert.throws(() => chartVersionFor({ mode: "pr", base: "0.19", sha: SHA, pr: 1 }), /not SemVer/);
  assert.throws(() => chartVersionFor({ mode: "pr", base: "0.19.1", sha: SHA, pr: 0 }), /PR number/);
  assert.throws(() => chartVersionFor({ mode: "delete", base: "0.19.1", sha: SHA }), /builds no chart/);
  // every generated version is SemVer (Helm's parser rejects anything else)
  for (const branch of ["dependabot/npm_and_yarn/x-1.2.3", "a.b.c", "UPPER/Case", "0007"]) {
    assert.ok(isSemver(chartVersionFor({ mode: "ref", base: "1.2.3", sha: SHA, branch })), branch);
  }
});

test("mode per event", () => {
  assert.equal(modeFor("pull_request", "opened", "branch"), "pr");
  assert.equal(modeFor("pull_request", "synchronize", "branch"), "pr");
  assert.equal(modeFor("pull_request", "closed", "branch"), "delete");
  assert.equal(modeFor("push", "", "branch"), "ref");
  assert.equal(modeFor("workflow_dispatch", "", "branch"), "ref");
  assert.equal(modeFor("push", "", "tag"), "release");
  assert.equal(modeFor("workflow_dispatch", "", "tag"), "");
  assert.equal(modeFor("schedule", "", "branch"), "");
});

test("names: namespace default <owner>/charts, PR charts in their own package", () => {
  assert.equal(namespaceFor("", "PlaneoDev"), "planeodev/charts");
  assert.equal(namespaceFor("/planeodev/helm/", "x"), "planeodev/helm");
  assert.throws(() => namespaceFor("bad ns", "x"), /not a valid OCI repository path/);
  assert.equal(chartRepository("ghcr.io", "planeodev/charts"), "oci://ghcr.io/planeodev/charts");
  assert.equal(chartRepository("ghcr.io", "planeodev/charts", 7), "oci://ghcr.io/planeodev/charts/pr/7");
  assert.equal(chartImageBase("oci://ghcr.io/planeodev/charts/pr/7", "paperclip-operator"), "ghcr.io/planeodev/charts/pr/7/paperclip-operator");
  assert.deepEqual(prPackage("planeodev/charts", "paperclip-operator", 7), { owner: "planeodev", name: "charts/pr/7/paperclip-operator" });
  assert.equal(ociTag("1.2.3+build.1"), "1.2.3_build.1");
  assert.equal(packageUrl("planeodev", "charts/pr/7/x"), "https://github.com/orgs/planeodev/packages/container/package/charts%2Fpr%2F7%2Fx");
});

test("Chart.yaml: top-level scalars only, quotes and comments stripped, dependencies detected", () => {
  const y = [
    "apiVersion: v2", "name: paperclip-operator", "description: >-", "  name: not-this", "version: '0.19.1' # x-release-please-version",
    'appVersion: "0.19.1"', "annotations:", "  version: 9.9.9",
  ].join("\n");
  assert.deepEqual(parseChartYaml(y), { apiVersion: "v2", name: "paperclip-operator", version: "0.19.1", appVersion: "0.19.1", hasDependencies: false });
  assert.equal(parseChartYaml(`${y}\ndependencies:\n  - name: redis\n    version: 1.0.0\n`).hasDependencies, true);
  assert.equal(parseChartYaml(`${y}\ndependencies: []\n`).hasDependencies, false);
  assert.throws(() => parseChartYaml("apiVersion: v2\nversion: 1.0.0\n"), /no name/);
  assert.throws(() => parseChartYaml("apiVersion: v2\nname: Bad_Name\nversion: 1.0.0\n"), /not a valid OCI path segment/);
});

test("helm push output: the digest is required", () => {
  const out = "Pushed: ghcr.io/planeodev/charts/pr/7/x:0.1.0-pr.7.abc1234\nDigest: sha256:" + "b".repeat(64) + "\n";
  assert.deepEqual(parsePushOutput(out), { pushed: "ghcr.io/planeodev/charts/pr/7/x:0.1.0-pr.7.abc1234", digest: "sha256:" + "b".repeat(64) });
  assert.throws(() => parsePushOutput("Error: unauthorized"), /printed no digest/);
});

test("render: object count and kinds; values files become --values flags", () => {
  const m = "---\napiVersion: v1\nkind: ServiceAccount\n---\nkind: Deployment\nspec:\n  template:\n    kind: notcounted\n---\nkind: \"Deployment\"\n";
  assert.deepEqual(renderedKinds(m), { objects: 3, kinds: ["Deployment", "ServiceAccount"] });
  assert.deepEqual(valuesArgs("a.yaml\n b.yaml ,c.yaml\n"), ["--values", "a.yaml", "--values", "b.yaml", "--values", "c.yaml"]);
  assert.deepEqual(valuesArgs(""), []);
});

test("comment: sticky marker per chart, pull + template commands, PR note", () => {
  const body = metaCommentBody({ chart: "x", version: "0.1.0-pr.7.abc1234", ref: "oci://ghcr.io/o/charts/pr/7/x:0.1.0-pr.7.abc1234",
    digest: "sha256:" + "c".repeat(64), tgzSha256: "d".repeat(64), mode: "pr", provenance: "none", packageLink: "https://github.com/orgs/o/p", runUrl: "https://r" });
  assert.ok(body.startsWith(commentMarker("x")));
  assert.match(body, /helm pull oci:\/\/ghcr.io\/o\/charts\/pr\/7\/x --version 0.1.0-pr.7.abc1234/);
  assert.match(body, /deleted when the PR closes/);
});

test("helm is the version + SHA-256 pinned by manifest-check's installer (one pin for the org)", () => {
  assert.match(VERSIONS.helm, /^3\.\d+\.\d+$/);
  for (const a of ["amd64", "arm64"]) assert.match(PINS[`helm-${a}`], /^[0-9a-f]{64}$/);
});

test("GitHub package of a branch/release chart vs a PR chart", async () => {
  const { chartPackage } = await import("./lib.ts");
  assert.deepEqual(chartPackage("planeodev/charts", "paperclip-operator"), { owner: "planeodev", name: "charts/paperclip-operator" });
  assert.deepEqual(chartPackage("planeodev/charts", "paperclip-operator", 9), { owner: "planeodev", name: "charts/pr/9/paperclip-operator" });
  assert.deepEqual(chartPackage("planeodev", "x"), { owner: "planeodev", name: "x" });
});
