// node --test actions/build/signer/vault-transit/plan.test.ts — the reusable's plan (pure) and the manual-mode
// provenance gate's pure parts (its runs are in sign.test.ts, mode manual).
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import planRun, { blobSubjectProblem, planSign, type PlanInput } from "./plan.ts";
import { cosignProvenanceArgs, ghProvenanceArgs, verifyProvenance } from "./provenance.ts";

const P: PlanInput = { event: "push", mode: "cosign", owner: "planeodev", transitKey: "", manualSignAs: "", provenance: "", subject: "dist/app.tar.gz" };

test("plan: CI modes sign with <owner>-ci-images by default; the owner is lower-cased", () => {
  assert.deepEqual(planSign(P), { sign: true, reason: "push: cosign", signerMode: "cosign", transitKey: "planeodev-ci-images", manual: false });
  assert.equal(planSign({ ...P, owner: "OhanaLabs-AI", mode: "digest" }).transitKey, "ohanalabs-ai-ci-images");
  assert.equal(planSign({ ...P, mode: "blob", transitKey: "planeodev-mirror-images" }).transitKey, "planeodev-mirror-images");
});

test("plan: pull_request / pull_request_target skip (sign=false), they do not fail", () => {
  for (const event of ["pull_request", "pull_request_target"]) {
    const p = planSign({ ...P, event });
    assert.equal(p.sign, false);
    assert.match(p.reason, /never sign/);
  }
  assert.equal(planSign({ ...P, event: "pull_request", mode: "manual", provenance: "cosign" }).sign, false);
});

test("Review Focus 1 — the manual-sign key is reachable only through mode manual, and mode manual only uses it", () => {
  assert.throws(() => planSign({ ...P, transitKey: "planeodev-manual-sign" }), /only vault-transit-sign.yaml mode manual/);
  assert.throws(() => planSign({ ...P, transitKey: "planeodev-release" }), /is not allowed/);
  assert.throws(() => planSign({ ...P, transitKey: "other-ci-images" }), /is not allowed/);
  assert.throws(() => planSign({ ...P, mode: "digest", transitKey: "other-manual-sign" }), /manual-sign key/);
  const m = planSign({ ...P, event: "workflow_dispatch", mode: "manual", provenance: "cosign" });
  assert.deepEqual(m, { sign: true, reason: "workflow_dispatch: manual sign (cosign) after the provenance check", signerMode: "cosign", transitKey: "planeodev-manual-sign", manual: true });
  assert.throws(() => planSign({ ...P, event: "workflow_dispatch", mode: "manual", provenance: "cosign", transitKey: "planeodev-ci-images" }), /signs with planeodev-manual-sign only/);
  assert.equal(planSign({ ...P, event: "workflow_dispatch", mode: "manual", provenance: "github", manualSignAs: "blob" }).signerMode, "blob");
});

test("plan: mode manual needs workflow_dispatch and a provenance kind; config errors throw", () => {
  assert.throws(() => planSign({ ...P, mode: "manual", provenance: "cosign" }), /workflow_dispatch/);
  assert.throws(() => planSign({ ...P, event: "workflow_dispatch", mode: "manual" }), /provenance: cosign \| github/);
  assert.throws(() => planSign({ ...P, event: "workflow_dispatch", mode: "manual", provenance: "cosign", manualSignAs: "blob" }), /provenance github for a file/);
  assert.throws(() => planSign({ ...P, event: "workflow_dispatch", mode: "manual", provenance: "github", manualSignAs: "digest" }), /manual-sign-as/);
  assert.throws(() => planSign({ ...P, mode: "keyless" }), /mode must be/);
  assert.throws(() => planSign({ ...P, owner: "bad owner" }), /invalid owner/);
  assert.throws(() => planSign({ ...P, transitKey: "../x" }), /invalid transit-key/);
});

function fakeCore() {
  const out: Record<string, string> = {};
  const summary: string[] = [];
  const logs: string[] = [];
  let failed = "";
  return {
    out, summary, logs, failed: () => failed,
    core: {
      getIDToken: async () => "J", setSecret: () => {}, info: (m: string) => logs.push(m), warning: (m: string) => logs.push(m), notice: (m: string) => logs.push(m),
      setOutput: (k: string, v: string | number) => { out[k] = String(v); }, setFailed: (m: string) => { failed = m; },
      summary: { addRaw: (t: string) => { summary.push(t); return { write: async () => undefined }; } },
    },
  };
}
async function withEnv(vars: Record<string, string>, fn: () => Promise<void>) {
  const keys = ["EVENT_NAME", "MODE", "OWNER", "TRANSIT_KEY", "MANUAL_SIGN_AS", "PROVENANCE", "SUBJECT", "SIGNER_WORKFLOWS", "REGISTRY"];
  const saved: Record<string, string | undefined> = {};
  for (const k of keys) { saved[k] = process.env[k]; delete process.env[k]; }
  Object.assign(process.env, vars);
  try { await fn(); } finally { for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
}

test("plan run: a pull_request writes a summary and outputs sign=false without failing; a bad config fails", async () => {
  const c = fakeCore();
  await withEnv({ EVENT_NAME: "pull_request", MODE: "cosign", OWNER: "planeodev", SUBJECT: "ghcr.io/x@sha256:1" }, () => planRun({ core: c.core }));
  assert.equal(c.failed(), "");
  assert.equal(c.out.sign, "false");
  assert.match(c.summary.join(""), /not signing/);
  const d = fakeCore();
  await withEnv({ EVENT_NAME: "push", MODE: "cosign", OWNER: "planeodev", TRANSIT_KEY: "planeodev-manual-sign" }, () => planRun({ core: d.core }));
  assert.match(d.failed(), /manual-sign key/);
  assert.equal(d.out.sign, "false");
  assert.match(d.summary.join(""), /invalid/);
});

const TMP = mkdtempSync(join(tmpdir(), "prov-test-"));
const D = "sha256:" + "cd".repeat(32);
const IMAGE = `ghcr.io/planeodev/vote@${D}`;
const WF = "ohanalabs-ai/github-platform/.github/workflows/docker-multiarch-cicd.yaml";
const CI_PEM = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ type: "spki", format: "pem" }).toString();

test("argv builders: cosign verify-attestation with the CI key + CUE; gh attestation verify with the builder", () => {
  assert.deepEqual(cosignProvenanceArgs(IMAGE, "/k.pub", "/p.cue", 3, "none"),
    ["verify-attestation", "--key", "/k.pub", "--insecure-ignore-tlog=true", "--new-bundle-format=false", "--type", "slsaprovenance1", "--policy", "/p.cue", IMAGE]);
  assert.deepEqual(ghProvenanceArgs(IMAGE, "cosign", "planeodev", WF), ["attestation", "verify", `oci://${IMAGE}`, "--owner", "planeodev", "--signer-workflow", WF]);
  assert.deepEqual(ghProvenanceArgs("dist/app.tar.gz", "blob", "planeodev", WF), ["attestation", "verify", "dist/app.tar.gz", "--owner", "planeodev", "--signer-workflow", WF]);
});

test("verifyProvenance: input errors fail before any exec (no CI PEM, unknown cosign, bad kind, bad org, no builders)", async () => {
  const base = { kind: "cosign", subject: IMAGE, signerMode: "cosign", org: "planeodev", workflows: [WF], ciPem: CI_PEM, major: 3, tmp: TMP, baseEnv: {}, ghToken: "" };
  for (const bad of [{ ciPem: "" }, { major: 0 }, { kind: "keyless" }, { org: "" }, { workflows: [] }, { signerMode: "blob" }]) {
    const c = fakeCore();
    let n = 0;
    const exec = { getExecOutput: async () => { n++; return { exitCode: 0, stdout: "", stderr: "" }; } };
    await assert.rejects(verifyProvenance(c.core, exec, { ...base, ...bad }), undefined, JSON.stringify(bad));
    assert.equal(n, 0, JSON.stringify(bad));
  }
});

test("plan: mode manual's signer-workflows may narrow the builder allow-list, never widen it", () => {
  const M = { ...P, event: "workflow_dispatch", mode: "manual", provenance: "cosign" };
  assert.equal(planSign({ ...M, signerWorkflows: "ohanalabs-ai/github-platform/.github/workflows/helm-chart-cicd.yaml" }).sign, true);
  assert.throws(() => planSign({ ...M, signerWorkflows: "planeodev/app/.github/workflows/build.yaml" }), /can only be narrowed/);
});

test("M3 — cosign: the registry logged in to with GITHUB_TOKEN is an allow-list (ghcr.io)", () => {
  assert.equal(planSign({ ...P, registry: "ghcr.io" }).sign, true);
  for (const r of ["ghcr.io.evil.example", "docker.io", "evil.example", ""]) assert.throws(() => planSign({ ...P, registry: r }), /is not allowed/, r);
  assert.equal(planSign({ ...P, mode: "digest", subject: "sha256:x", registry: "docker.io" }).sign, true, "no login outside cosign");
});

test("M4 — blob: the subject stays inside the downloaded artifact", () => {
  for (const ok of ["app.tar.gz", "dist/app.tar.gz", "./a/b..c"]) assert.equal(blobSubjectProblem(ok), "", ok);
  for (const bad of ["", "/etc/passwd", "../../.ssh/id", "a/../../b", "a\\..\\b", "C:/x", "-x"]) assert.notEqual(blobSubjectProblem(bad), "", bad);
  assert.throws(() => planSign({ ...P, mode: "blob", subject: "../../runner/.credentials" }), /'\.\.' segment/);
  assert.throws(() => planSign({ ...P, event: "workflow_dispatch", mode: "manual", provenance: "github", manualSignAs: "blob", subject: "/etc/hosts" }), /not absolute/);
});

test("M8 — the plan summary cannot break out of its code spans (backticks, pipes)", async () => {
  const c = fakeCore();
  await withEnv({ EVENT_NAME: "pull_request", MODE: "cosign", OWNER: "planeodev", SUBJECT: "ghcr.io/x`<b>|y`@sha256:1" }, () => planRun({ core: c.core }));
  const row = c.summary.join("").split("\n").find((l) => l.startsWith("| subject"))!;
  assert.equal((row.match(/`/g) || []).length, 2, row);
  assert.match(row, /\\\|/);
});
