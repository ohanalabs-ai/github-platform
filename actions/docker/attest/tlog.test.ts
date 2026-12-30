// node --test actions/docker/attest/tlog.test.ts — plan Task 1.5: attest on the vault-transit signer's rules (tlog,
// rekor-url, pinned public key, SBOM attestation verify). A fake cosign; the token revoke goes to a closed local
// port (no network).
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decideTlog, signFlags, verifyFlags } from "./policy.ts";
import planRun from "./plan.ts";
import signRun from "./sign.ts";
import verifyRun from "./verify.ts";
import { encodeIdentity } from "./identity.ts";
import { claimsFrom } from "./provenance.ts";

const TMP = mkdtempSync(join(tmpdir(), "attest-tlog-"));
const IMAGE = `ghcr.io/planeodev/vote@sha256:${"ef".repeat(32)}`;
const BUILDER = "ohanalabs-ai/github-platform/.github/workflows/docker-multiarch-cicd.yaml";
const pem = () => generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ type: "spki", format: "pem" }).toString();
const VAULT_PEM = pem();
const OTHER_PEM = pem();
const file = (n: string, c: string) => { const f = join(TMP, n); writeFileSync(f, c); return f; };
const SBOM = file("sbom.spdx.json", "{}");

const base = {
  repository: "planeodev/docker-voting-app-example", ref: "refs/heads/main", sha: "a".repeat(40),
  workflow_ref: "planeodev/docker-voting-app-example/.github/workflows/ci.yaml@refs/heads/main", event_name: "push",
  run_id: "7", run_attempt: "1", repository_owner_id: "1",
};
const BUILD = encodeIdentity(claimsFrom({ ...base, job_workflow_ref: `${BUILDER}@refs/heads/main` }));
const SELF_JWT = `h.${Buffer.from(JSON.stringify({ ...base, job_workflow_ref: "ohanalabs-ai/github-platform/.github/workflows/docker-image-attest.yaml@refs/heads/main" })).toString("base64url")}.s`;

function fakeCore(jwt = SELF_JWT) {
  const out: Record<string, string> = {};
  const summary: string[] = [];
  let failed = "";
  return {
    out, summary, failed: () => failed,
    core: {
      getIDToken: async () => jwt, setSecret: () => {}, info: () => {}, notice: () => {}, warning: () => {}, exportVariable: () => {},
      setOutput: (k: string, v: string | number) => { out[k] = String(v); }, setFailed: (m: string) => { failed = m; },
      summary: { addRaw: (t: string) => { summary.push(t); return { write: async () => undefined }; } },
    },
  };
}
function fakeExec(o: { version?: string; pub?: string; attestStderr?: string } = {}) {
  const calls: { args: string[]; keyFile?: string }[] = [];
  const rec = (args: string[]) => {
    const c: { args: string[]; keyFile?: string } = { args };
    if (args[0]?.startsWith("verify")) c.keyFile = readFileSync(args[args.indexOf("--key") + 1], "utf8");
    calls.push(c);
  };
  return {
    calls,
    exec: {
      exec: async (_cmd: string, args: string[] = []) => { rec(args); return 0; },
      getExecOutput: async (_cmd: string, args: string[] = []) => {
        rec(args);
        if (args[0] === "version") return { exitCode: 0, stdout: o.version ?? '{"gitVersion":"v3.1.3"}', stderr: "" };
        if (args[0] === "public-key") return { exitCode: 0, stdout: o.pub ?? VAULT_PEM, stderr: "" };
        if (args[0] === "attest" && o.attestStderr) return { exitCode: 0, stdout: "", stderr: o.attestStderr };
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    },
  };
}
const KEYS = ["MODE", "SUBJECT", "BUILD_IDENTITY", "TRANSIT_KEY", "TRANSIT_PATH", "VAULT_ADDR", "VAULT_TOKEN", "VAULT_CACERT", "SBOM_FILE", "SIGNER_WORKFLOW", "ORG", "TLOG", "REKOR_URL", "PUBLIC_KEY", "REPO_VISIBILITY", "RUNNER_TEMP", "GITHUB_REPOSITORY", "GITHUB_REF", "GITHUB_EVENT_NAME", "EVENT_NAME", "REF", "SIGNING_REFS", "VAULT_URL", "VAULT_ROLE", "VAULT_CA_CERT", "SIGNED", "PUBLIC_KEY_B64", "KEY_REF", "PINNED_PUBLIC_KEY", "SBOM_ATTESTED", "SIGN_PULL_REQUESTS", "REPOSITORY", "HEAD_REPOSITORY"];
async function withEnv(vars: Record<string, string>, fn: () => Promise<void>) {
  const saved: Record<string, string | undefined> = {};
  for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  Object.assign(process.env, vars);
  try { await fn(); } finally { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
}
const SIGN_ENV = {
  MODE: "provenance", SUBJECT: IMAGE, BUILD_IDENTITY: BUILD, TRANSIT_KEY: "planeodev-ci-images", VAULT_ADDR: "http://127.0.0.1:9", VAULT_TOKEN: "hvs.T",
  SBOM_FILE: SBOM, SIGNER_WORKFLOW: BUILDER, ORG: "planeodev", RUNNER_TEMP: TMP, GITHUB_REPOSITORY: base.repository, GITHUB_REF: base.ref, GITHUB_EVENT_NAME: "push",
};
const NONE3 = ["--yes", "--use-signing-config=false", "--tlog-upload=false", "--new-bundle-format=false"];
const VNONE3 = ["--insecure-ignore-tlog=true", "--new-bundle-format=false"];

test("policy: the default (tlog none) flags are exactly the ones before Task 1.5", () => {
  assert.deepEqual(signFlags(3), NONE3);
  assert.deepEqual(signFlags(2), ["--yes", "--tlog-upload=false"]);
  assert.deepEqual(verifyFlags(3), VNONE3);
  assert.deepEqual(verifyFlags(2), ["--insecure-ignore-tlog=true"]);
  assert.deepEqual(signFlags(3, "private", "https://rekor.internal"), ["--yes", "--use-signing-config=false", "--rekor-url", "https://rekor.internal", "--new-bundle-format=false"]);
  assert.equal(decideTlog({ tlog: "private", repoVisibility: "private", rekorUrl: "https://rekor.sigstore.dev" }).ok, false);
});

test("plan: tlog public on a private repo fails BEFORE the Vault login; the default still signs", async () => {
  const planEnv = { EVENT_NAME: "push", REF: "refs/heads/main", SIGNING_REFS: "refs/heads/main", VAULT_URL: "https://v", VAULT_ROLE: "r", TRANSIT_KEY: "k", RUNNER_TEMP: TMP };
  const a = fakeCore();
  await withEnv({ ...planEnv, TLOG: "public", REPO_VISIBILITY: "private" }, () => planRun({ core: a.core } as never));
  assert.match(a.failed(), /refused before the Vault login: tlog: public is refused on a private/);
  assert.equal(a.out.sign, "false");
  const b = fakeCore();
  await withEnv(planEnv, () => planRun({ core: b.core } as never));
  assert.equal(b.failed(), "");
  assert.equal(b.out.sign, "true");
  const c = fakeCore();
  await withEnv({ ...planEnv, EVENT_NAME: "pull_request", TLOG: "public", REPO_VISIBILITY: "private" }, () => planRun({ core: c.core } as never));
  assert.equal(c.failed(), "", "a run that does not sign is not refused for its tlog");
});

test("sign (provenance, default tlog none): today's argv, plus the SBOM attestation round trip", async () => {
  const c = fakeCore();
  const x = fakeExec();
  await withEnv(SIGN_ENV, () => signRun({ core: c.core, exec: x.exec } as never));
  assert.equal(c.failed(), "");
  assert.equal(c.out.signed, "true");
  assert.equal(c.out["sbom-attested"], "true");
  const pub = join(TMP, "cosign.pub");
  assert.deepEqual(x.calls.map((cl) => cl.args), [
    ["version", "--json"],
    ["public-key", "--key", "hashivault://planeodev-ci-images"],
    ["sign", ...NONE3, "--recursive", "--key", "hashivault://planeodev-ci-images", IMAGE],
    ["attest", ...NONE3, "--key", "hashivault://planeodev-ci-images", "--type", "slsaprovenance1", "--predicate", join(TMP, "slsa-provenance.json"), IMAGE],
    ["attest", ...NONE3, "--key", "hashivault://planeodev-ci-images", "--type", "spdxjson", "--predicate", SBOM, IMAGE],
    ["verify", "--key", pub, ...VNONE3, IMAGE],
    ["verify-attestation", "--key", pub, ...VNONE3, "--type", "slsaprovenance1", "--policy", join(TMP, "approved-build.cue"), IMAGE],
    ["verify-attestation", "--key", pub, ...VNONE3, "--type", "spdxjson", IMAGE],
  ]);
  assert.match(c.summary.join(""), /no transparency log/);
});

test("sign: a pinned key that is not Vault's refuses before anything is signed; a matching one is what verify reads", async () => {
  const a = fakeCore();
  const x = fakeExec();
  await withEnv({ ...SIGN_ENV, PUBLIC_KEY: file("other.pub", OTHER_PEM) }, () => signRun({ core: a.core, exec: x.exec } as never));
  assert.match(a.failed(), /pinned public key does not match hashivault:\/\/planeodev-ci-images/);
  assert.equal(a.out.signed, "false");
  assert.ok(!x.calls.some((cl) => cl.args[0] === "sign" || cl.args[0] === "attest"));
  const b = fakeCore();
  const y = fakeExec();
  const pinnedFile = file("pinned.pub", VAULT_PEM);
  await withEnv({ ...SIGN_ENV, PUBLIC_KEY: pinnedFile }, () => signRun({ core: b.core, exec: y.exec } as never));
  assert.equal(b.failed(), "");
  for (const cl of y.calls.filter((cl) => cl.args[0].startsWith("verify"))) assert.equal(cl.keyFile, VAULT_PEM);
  assert.match(b.summary.join(""), /the pinned public key/);
});

test("sign: tlog private → --rekor-url on every sign/attest/verify; public on a private repo or an unknown cosign version is refused", async () => {
  const c = fakeCore();
  const x = fakeExec();
  await withEnv({ ...SIGN_ENV, TLOG: "private", REKOR_URL: "https://rekor.internal.example", REPO_VISIBILITY: "private" }, () => signRun({ core: c.core, exec: x.exec } as never));
  assert.equal(c.failed(), "");
  for (const cl of x.calls.filter((cl) => ["sign", "attest", "verify", "verify-attestation"].includes(cl.args[0]))) {
    assert.ok(cl.args.includes("--rekor-url") && cl.args.includes("https://rekor.internal.example"), cl.args.join(" "));
    assert.ok(!cl.args.includes("--tlog-upload=false") && !cl.args.includes("--insecure-ignore-tlog=true"));
  }
  const d = fakeCore();
  const y = fakeExec();
  await withEnv({ ...SIGN_ENV, TLOG: "public", REPO_VISIBILITY: "internal" }, () => signRun({ core: d.core, exec: y.exec } as never));
  assert.match(d.failed(), /tlog: public is refused on a internal/);
  assert.equal(y.calls.length, 0);
  const e = fakeCore();
  const z = fakeExec({ version: "garbage" });
  await withEnv({ ...SIGN_ENV, TLOG: "public", REPO_VISIBILITY: "public" }, () => signRun({ core: e.core, exec: z.exec } as never));
  assert.match(e.failed(), /cosign version unknown/);
  assert.deepEqual(z.calls.map((cl) => cl.args[0]), ["version"]);
});

test("verify job: the pinned key replaces the exported one; SBOM_ATTESTED adds the spdxjson check; defaults unchanged", async () => {
  const vEnv = { SUBJECT: IMAGE, SIGNED: "true", PUBLIC_KEY_B64: Buffer.from(VAULT_PEM).toString("base64"), KEY_REF: "hashivault://planeodev-ci-images", ORG: "planeodev", SIGNER_WORKFLOW: BUILDER, RUNNER_TEMP: TMP };
  const a = fakeCore();
  const x = fakeExec();
  await withEnv(vEnv, () => verifyRun({ core: a.core, exec: x.exec } as never));
  assert.equal(a.out.verified, "true");
  assert.deepEqual(x.calls.map((cl) => cl.args.slice(0, 1).concat(cl.args.filter((s) => s.startsWith("--") && s !== "--key" && s !== "--policy" && s !== "--type"))), [
    ["version", "--json"], ["verify", ...VNONE3], ["verify-attestation", ...VNONE3],
  ]);
  const b = fakeCore();
  const y = fakeExec();
  await withEnv({ ...vEnv, PINNED_PUBLIC_KEY: file("pinned-other.pub", OTHER_PEM), SBOM_ATTESTED: "true" }, () => verifyRun({ core: b.core, exec: y.exec } as never));
  const verifies = y.calls.filter((cl) => cl.args[0].startsWith("verify"));
  assert.equal(verifies.length, 3);
  for (const cl of verifies) assert.equal(cl.keyFile, OTHER_PEM, "the pinned PEM, not the exported one");
  assert.equal(verifies[2].args[verifies[2].args.indexOf("--type") + 1], "spdxjson");
  const c = fakeCore();
  await withEnv({ ...vEnv, PINNED_PUBLIC_KEY: join(TMP, "missing.pub") }, () => verifyRun({ core: c.core, exec: fakeExec().exec } as never));
  assert.equal(c.out.verified, "false");
  assert.match(c.failed(), /pinned public key: .*does not exist/);
});

// ── pull_request signing (the client's sign-pull-requests switch, a <org>-pr-images key) ──
const PRB = { ...base, ref: "refs/pull/13/merge", event_name: "pull_request" };
const PR_BUILD = encodeIdentity(claimsFrom({ ...PRB, job_workflow_ref: `${BUILDER}@refs/heads/main` }));
const PR_JWT = `h.${Buffer.from(JSON.stringify({ ...PRB, job_workflow_ref: "ohanalabs-ai/github-platform/.github/workflows/docker-image-attest.yaml@refs/heads/main" })).toString("base64url")}.s`;
const PR_SIGN_ENV = {
  ...SIGN_ENV, BUILD_IDENTITY: PR_BUILD, TRANSIT_KEY: "planeodev-pr-images", GITHUB_REF: PRB.ref, GITHUB_EVENT_NAME: "pull_request",
  SIGN_PULL_REQUESTS: "true", HEAD_REPOSITORY: base.repository,
};

test("plan: a pull_request signs only with the switch, from the same repo, with a -pr-images key", async () => {
  const planEnv = { EVENT_NAME: "pull_request", REF: PRB.ref, SIGNING_REFS: "refs/heads/main", VAULT_URL: "https://v", VAULT_ROLE: "gha-planeodev-pr-image-signer", TRANSIT_KEY: "planeodev-pr-images", RUNNER_TEMP: TMP, REPOSITORY: base.repository, HEAD_REPOSITORY: base.repository };
  const off = fakeCore();
  await withEnv(planEnv, () => planRun({ core: off.core } as never));
  assert.equal(off.out.sign, "false");
  assert.equal(off.out.scope, "pull-request");
  const on = fakeCore();
  await withEnv({ ...planEnv, SIGN_PULL_REQUESTS: "true" }, () => planRun({ core: on.core } as never));
  assert.equal(on.failed(), "");
  assert.equal(on.out.sign, "true");
  const fork = fakeCore();
  await withEnv({ ...planEnv, SIGN_PULL_REQUESTS: "true", HEAD_REPOSITORY: "someone/fork" }, () => planRun({ core: fork.core } as never));
  assert.equal(fork.out.sign, "false");
  const releaseKey = fakeCore();
  await withEnv({ ...planEnv, SIGN_PULL_REQUESTS: "true", TRANSIT_KEY: "planeodev-ci-images" }, () => planRun({ core: releaseKey.core } as never));
  assert.match(releaseKey.failed(), /pr-images key/);
  assert.notEqual(releaseKey.out.sign, "true");
});

test("sign: a same-repo PR with the switch signs with the PR key and asserts the refs/pull CUE", async () => {
  const c = fakeCore(PR_JWT);
  const x = fakeExec();
  await withEnv(PR_SIGN_ENV, () => signRun({ core: c.core, exec: x.exec } as never));
  assert.equal(c.failed(), "");
  assert.equal(c.out.signed, "true");
  assert.ok(x.calls.some((cl) => cl.args[0] === "sign" && cl.args.includes("hashivault://planeodev-pr-images")));
  const cue = readFileSync(join(TMP, "approved-build.cue"), "utf8");
  assert.match(cue, /refs\/pull\/\[0-9\]\+\/merge/);
  assert.doesNotMatch(cue, /main\|develop/);
});

test("sign (defence in depth): a PR without the switch, from a fork, or with the release key never reaches cosign sign", async () => {
  for (const extra of [{ SIGN_PULL_REQUESTS: "" }, { HEAD_REPOSITORY: "someone/fork" }, { TRANSIT_KEY: "planeodev-ci-images" }, { GITHUB_EVENT_NAME: "pull_request_target" }]) {
    const c = fakeCore(PR_JWT);
    const x = fakeExec();
    await withEnv({ ...PR_SIGN_ENV, ...extra }, () => signRun({ core: c.core, exec: x.exec } as never));
    assert.match(c.failed(), /refusing to sign|pr-images key/, JSON.stringify(extra));
    assert.ok(!x.calls.some((cl) => cl.args[0] === "sign"), JSON.stringify(extra));
  }
});

test("sign: the provenance attestation's tlog index becomes the tlog-index output (empty for tlog none)", async () => {
  const c = fakeCore();
  await withEnv({ ...SIGN_ENV, TLOG: "public", REPO_VISIBILITY: "public" }, () => signRun({ core: c.core, exec: fakeExec({ attestStderr: "tlog entry created with index: 4711\n" }).exec } as never));
  assert.equal(c.failed(), "");
  assert.equal(c.out["tlog-index"], "4711");
  const d = fakeCore();
  await withEnv(SIGN_ENV, () => signRun({ core: d.core, exec: fakeExec({ attestStderr: "tlog entry created with index: 9\n" }).exec } as never));
  assert.equal(d.out["tlog-index"], "");
});
