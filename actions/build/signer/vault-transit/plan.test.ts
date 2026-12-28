// node --test actions/build/signer/vault-transit/plan.test.ts — the reusable's plan (pure) and the manual-mode
// provenance gate (fake exec).
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import planRun, { planSign, type PlanInput } from "./plan.ts";
import provenanceRun, { cosignProvenanceArgs, ghProvenanceArgs } from "./provenance.ts";

const P: PlanInput = { event: "push", mode: "cosign", owner: "planeodev", transitKey: "", manualSignAs: "", provenance: "" };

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
  assert.throws(() => planSign({ ...P, transitKey: "planeodev-manual-sign" }), /reachable only through mode manual/);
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
  const keys = ["EVENT_NAME", "MODE", "OWNER", "TRANSIT_KEY", "MANUAL_SIGN_AS", "PROVENANCE", "SUBJECT", "SIGNER_MODE", "PROVENANCE_PUBLIC_KEY", "PROVENANCE_TLOG", "ORG", "SIGNER_WORKFLOW", "GH_TOKEN", "RUNNER_TEMP"];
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

function fakeExec(exitCode: number, stderr = "") {
  const calls: { cmd: string; args: string[]; env: Record<string, string>; files: Record<string, string> }[] = [];
  return {
    calls,
    exec: {
      getExecOutput: async (cmd: string, args: string[] = [], opts: { env?: Record<string, string> } = {}) => {
        const files: Record<string, string> = {};
        for (const f of ["--key", "--policy"]) if (args.includes(f)) files[f] = readFileSync(args[args.indexOf(f) + 1], "utf8");
        calls.push({ cmd, args, env: opts.env ?? {}, files });
        if (args[0] === "version") return { exitCode: 0, stdout: '{"gitVersion":"v3.1.3"}', stderr: "" };
        return { exitCode, stdout: "", stderr };
      },
    },
  };
}

test("argv builders: cosign verify-attestation with the CI key + CUE; gh attestation verify with the builder", () => {
  assert.deepEqual(cosignProvenanceArgs(IMAGE, "/k.pub", "/p.cue", 3, "none"),
    ["verify-attestation", "--key", "/k.pub", "--insecure-ignore-tlog=true", "--new-bundle-format=false", "--type", "slsaprovenance1", "--policy", "/p.cue", IMAGE]);
  assert.deepEqual(ghProvenanceArgs(IMAGE, "cosign", "planeodev", WF), ["attestation", "verify", `oci://${IMAGE}`, "--owner", "planeodev", "--signer-workflow", WF]);
  assert.deepEqual(ghProvenanceArgs("dist/app.tar.gz", "blob", "planeodev", WF), ["attestation", "verify", "dist/app.tar.gz", "--owner", "planeodev", "--signer-workflow", WF]);
});

test("provenance cosign: verified with the PINNED CI key and the approved-build CUE; no Vault token in the env", async () => {
  const keyFile = join(TMP, "ci.pub");
  writeFileSync(keyFile, CI_PEM);
  const c = fakeCore();
  const x = fakeExec(0);
  await withEnv({ PROVENANCE: "cosign", SUBJECT: IMAGE, SIGNER_MODE: "cosign", PROVENANCE_PUBLIC_KEY: keyFile, ORG: "planeodev", SIGNER_WORKFLOW: WF, RUNNER_TEMP: TMP }, () =>
    provenanceRun({ core: c.core, exec: x.exec }));
  assert.equal(c.failed(), "");
  assert.equal(c.out.verified, "true");
  const v = x.calls[1];
  assert.equal(v.args[0], "verify-attestation");
  assert.equal(v.files["--key"], CI_PEM, "the pinned CI key, byte for byte");
  assert.match(v.files["--policy"], /builder: \{\n\s+id: =~"\^https:\/\/github\\\\.com\/ohanalabs-ai\/github-platform\/\\\\.github\/workflows\/docker-multiarch-cicd\\\\.yaml@"/);
  assert.equal(v.env.VAULT_TOKEN, undefined);
});

test("provenance: a subject without our builder's provenance is refused (the step fails, nothing is signed)", async () => {
  const keyFile = join(TMP, "ci2.pub");
  writeFileSync(keyFile, CI_PEM);
  for (const vars of [{ PROVENANCE: "cosign", PROVENANCE_PUBLIC_KEY: keyFile }, { PROVENANCE: "github", GH_TOKEN: "ghs_job" }]) {
    const c = fakeCore();
    const x = fakeExec(1, "Error: none of the attestations matched the predicate type");
    await withEnv({ SUBJECT: IMAGE, SIGNER_MODE: "cosign", ORG: "planeodev", SIGNER_WORKFLOW: WF, RUNNER_TEMP: TMP, ...vars }, () => provenanceRun({ core: c.core, exec: x.exec }));
    assert.match(c.failed(), /does not carry .* provenance .* refusing to sign it on demand/);
    assert.equal(c.out.verified, "false");
    assert.doesNotMatch(c.summary.join(""), /none of the attestations/, "stderr stays in the log");
  }
});

test("provenance github: gh gets GH_TOKEN in its own env only; input errors fail before any exec", async () => {
  const c = fakeCore();
  const x = fakeExec(0);
  await withEnv({ PROVENANCE: "github", SUBJECT: IMAGE, SIGNER_MODE: "cosign", ORG: "planeodev", SIGNER_WORKFLOW: WF, GH_TOKEN: "ghs_job", RUNNER_TEMP: TMP }, () => provenanceRun({ core: c.core, exec: x.exec }));
  assert.equal(c.out.verified, "true");
  assert.equal(x.calls[0].cmd, "gh");
  assert.equal(x.calls[0].env.GH_TOKEN, "ghs_job");
  assert.ok(!x.calls[0].args.join(" ").includes("ghs_job"));
  for (const vars of [{ PROVENANCE: "cosign" }, { PROVENANCE: "keyless" }, { SIGNER_WORKFLOW: "not/a/workflow" }, { SUBJECT: "ghcr.io/x:latest" }, { ORG: "" }]) {
    const d = fakeCore();
    const y = fakeExec(0);
    await withEnv({ PROVENANCE: "github", SUBJECT: IMAGE, SIGNER_MODE: "cosign", ORG: "planeodev", SIGNER_WORKFLOW: WF, RUNNER_TEMP: TMP, ...vars }, () => provenanceRun({ core: d.core, exec: y.exec }));
    assert.notEqual(d.failed(), "", JSON.stringify(vars));
    assert.ok(!y.calls.some((cl) => cl.args[0] === "verify-attestation" || cl.cmd === "gh"), JSON.stringify(vars));
  }
});
