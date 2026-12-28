// node --test actions/build/signer/vault-transit/sign.test.ts — a fake Vault (injected Http, real ECDSA keys)
// and a fake exec for cosign. No network, no Vault, no cosign.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import run, { cosignEnv, cosignEnvAllowed, loadPublicKey, parseInputs, parsePredicates, sameKey, signArgs, tlogIndex, verifyArgs } from "./sign.ts";
import { STATEMENT_TYPE, verifyStatement } from "../../../secrets/vault/lib/sign-digest.ts";
import type { Http, HttpRequest } from "../../../secrets/vault/lib/client.ts";

const D = "sha256:" + "ab".repeat(32);
const IMAGE = `ghcr.io/planeodev/vote@${D}`;
const TMP = mkdtempSync(join(tmpdir(), "signer-test-"));
const keyPair = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return { priv: privateKey, pem: publicKey.export({ type: "spki", format: "pem" }).toString() };
};
const A = keyPair();
const B = keyPair();
const pemFile = (name: string, pem: string) => { const f = join(TMP, name); writeFileSync(f, pem); return f; };
const BLOB = pemFile("release.tar.gz", "the release bytes");
const PRED = pemFile("provenance.json", "{}");

interface FakeVaultOpts { reportPem?: string; signWith?: KeyObject; signStatus?: number; keyFlags?: Record<string, unknown>; version?: number; extraKeys?: Record<string, string> }
function fakeVault(o: FakeVaultOpts = {}) {
  const calls: HttpRequest[] = [];
  const version = o.version ?? 2;
  const http: Http = async (req) => {
    calls.push(req);
    const p = `${req.method} ${new URL(req.url).pathname}`;
    if (p === "POST /v1/auth/github-jwt/login") return { status: 200, json: { auth: { client_token: "hvs.CLIENT_TOKEN", lease_duration: 900, policies: ["default", "ci-image-signer-planeodev"] } } };
    if (p === "GET /v1/transit/keys/planeodev-ci-images")
      return { status: 200, json: { data: { type: "ecdsa-p256", exportable: false, allow_plaintext_backup: false, latest_version: version, keys: { [String(version)]: { public_key: o.reportPem ?? A.pem } }, ...(o.keyFlags ?? {}) } } };
    if (p === "POST /v1/transit/sign/planeodev-ci-images/sha2-256") {
      if (o.signStatus) return { status: o.signStatus, json: { errors: ["permission denied"] } };
      const input = Buffer.from(JSON.parse(req.body!).input, "base64");
      return { status: 200, json: { data: { signature: `vault:v${version}:${cryptoSign("sha256", input, o.signWith ?? A.priv).toString("base64")}` } } };
    }
    if (p === "POST /v1/auth/token/revoke-self") return { status: 204, json: null };
    // other keys (mode manual: <owner>-manual-sign signs; <owner>-ci-images is read for the provenance check)
    const km = /^GET \/v1\/transit\/keys\/(.+)$/.exec(p);
    if (km && o.extraKeys?.[km[1]] !== undefined)
      return { status: 200, json: { data: { type: "ecdsa-p256", exportable: false, allow_plaintext_backup: false, latest_version: 1, keys: { "1": { public_key: o.extraKeys[km[1]] } } } } };
    return { status: 404, json: { errors: [] } };
  };
  return { http, calls, paths: () => calls.map((c) => `${c.method} ${new URL(c.url).pathname}`) };
}

interface ExecCall { cmd: string; args: string[]; env: Record<string, string>; keyFile?: string }
/** A fake cosign. `signedBy`: the PEM of the key that "really" signed — verify then checks the --key file against it (a real two-key check). */
function fakeExec(o: { fail?: Record<string, number>; stderr?: Record<string, string>; stdout?: Record<string, string>; version?: string; signedBy?: string; attestedBy?: string; files?: Record<string, string>[] } = {}) {
  const calls: ExecCall[] = [];
  return {
    calls,
    exec: {
      getExecOutput: async (cmd: string, args: string[] = [], opts: { env?: Record<string, string> } = {}) => {
        const call: ExecCall = { cmd, args, env: opts.env ?? {} };
        calls.push(call);
        if (args[0] === "version") return { exitCode: 0, stdout: o.version ?? '{"gitVersion":"v3.1.3"}', stderr: "" };
        if (args.includes("--policy")) {
          // mode manual's provenance check: the attestation was "really" made by attestedBy
          call.keyFile = readFileSync(args[args.indexOf("--key") + 1], "utf8");
          o.files?.push({ key: call.keyFile, policy: readFileSync(args[args.indexOf("--policy") + 1], "utf8") });
          if (o.attestedBy !== undefined && !sameKey(call.keyFile, o.attestedBy)) return { exitCode: 1, stdout: "", stderr: "Error: no matching attestations: none of the attestations matched the predicate type" };
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0]?.startsWith("verify") && args.includes("--key")) {
          call.keyFile = readFileSync(args[args.indexOf("--key") + 1], "utf8");
          if (o.signedBy !== undefined && !sameKey(call.keyFile, o.signedBy)) return { exitCode: 1, stdout: "", stderr: "Error: no matching signatures: invalid signature when validating ASN.1 encoded signature" };
        }
        return { exitCode: o.fail?.[args[0]] ?? 0, stdout: o.stdout?.[args[0]] ?? "", stderr: o.stderr?.[args[0]] ?? "" };
      },
    },
  };
}

function fakeCore() {
  const order: string[] = [];
  const out: Record<string, string> = {};
  const summary: string[] = [];
  const auds: (string | undefined)[] = [];
  let failed = "";
  const core = {
    getIDToken: async (aud?: string) => { auds.push(aud); order.push("jwt"); return "THE.GITHUB.JWT"; },
    setSecret: (s: string) => order.push(`mask:${s}`),
    setOutput: (k: string, v: string | number) => { out[k] = String(v); },
    setFailed: (m: string) => { failed = m; order.push(`failed:${m}`); },
    info: (m: string) => order.push(`info:${m}`),
    warning: (m: string) => order.push(`warning:${m}`),
    summary: { addRaw: (t: string) => { summary.push(t); return { write: async () => undefined }; } },
  };
  return { core, order, out, summary, auds, failed: () => failed };
}

const KEYS = ["MODE", "SUBJECT", "SUBJECT_NAME", "VAULT_URL", "VAULT_AUTH_PATH", "VAULT_ROLE", "VAULT_AUDIENCE", "VAULT_CA_CERT", "VAULT_NAMESPACE", "VAULT_TOKEN", "TRANSIT_PATH", "TRANSIT_KEY", "TLOG", "REKOR_URL", "PUBLIC_KEY", "ATTEST_PREDICATES", "SIGNING_REFS", "EVENT_NAME", "REF", "REPO_VISIBILITY", "RUNNER_TEMP", "GITHUB_REPOSITORY", "GITHUB_REF", "GITHUB_SHA", "GITHUB_RUN_ID", "GITHUB_WORKFLOW_REF", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_URL", "OWNER", "VAULT_TRANSIT_SIGN_REUSABLE", "MANUAL_PROVENANCE", "MANUAL_SIGNER_WORKFLOWS", "GH_TOKEN"];
const BASE = {
  VAULT_URL: "https://vault.platform.example", VAULT_ROLE: "gha-planeodev-image-signer", VAULT_AUTH_PATH: "github-jwt",
  TRANSIT_KEY: "planeodev-ci-images", TRANSIT_PATH: "transit", TLOG: "none", SIGNING_REFS: "main,develop", OWNER: "planeodev",
  EVENT_NAME: "push", REF: "refs/heads/main", REPO_VISIBILITY: "public", RUNNER_TEMP: TMP,
  GITHUB_REPOSITORY: "planeodev/docker-voting-app-example", GITHUB_REF: "refs/heads/main", GITHUB_SHA: "c".repeat(40), GITHUB_RUN_ID: "42",
  GITHUB_WORKFLOW_REF: "planeodev/docker-voting-app-example/.github/workflows/ci.yaml@refs/heads/main",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "RUNNER_OIDC_REQUEST_TOKEN", ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.example",
};
async function withEnv(vars: Record<string, string>, fn: () => Promise<void>) {
  const saved: Record<string, string | undefined> = {};
  for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  Object.assign(process.env, BASE, vars);
  try { await fn(); } finally {
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}
const SECRETS = ["THE.GITHUB.JWT", "hvs.CLIENT_TOKEN"];
function assertNoSecretsIn(text: string, what: string) { for (const s of SECRETS) assert.ok(!text.includes(s), `${what} must not hold ${s}`); }

test("digest: login → key → Transit sign → local verify → revoke; same statement format as sign-digest; masked before any log", async () => {
  const v = fakeVault();
  const c = fakeCore();
  const x = fakeExec();
  await withEnv({ MODE: "digest", SUBJECT: D, SUBJECT_NAME: "release/v1.2.3.tar.gz", VAULT_AUDIENCE: "https://vault.platform.example/planeodev" }, () =>
    run({ core: c.core, exec: x.exec }, { http: v.http, now: () => new Date("2026-12-28T00:00:00Z") }));
  assert.equal(c.failed(), "");
  assert.deepEqual(v.paths(), ["POST /v1/auth/github-jwt/login", "GET /v1/transit/keys/planeodev-ci-images", "POST /v1/transit/sign/planeodev-ci-images/sha2-256", "POST /v1/auth/token/revoke-self"]);
  assert.deepEqual(c.auds, ["https://vault.platform.example/planeodev"]);
  assert.equal(x.calls.length, 0, "digest mode runs no cosign");
  const stmt = Buffer.from(c.out["statement-b64"], "base64").toString("utf8");
  const s = JSON.parse(stmt);
  assert.equal(s._type, STATEMENT_TYPE);
  assert.deepEqual(s.subject, { name: "release/v1.2.3.tar.gz", digest: D });
  assert.equal(s.key, "planeodev-ci-images");
  assert.equal(s.signer.repository, "planeodev/docker-voting-app-example");
  assert.equal(s.signed_at, "2026-12-28T00:00:00.000Z");
  assert.match(c.out.signature, /^vault:v2:/);
  assert.equal(c.out["key-version"], "2");
  assert.equal(c.out.verified, "true");
  assert.equal(verifyStatement(stmt, c.out.signature, Buffer.from(c.out["public-key-b64"], "base64").toString()), true, "anyone with the public key can verify");
  // the JWT and the client token are masked before any core.info
  const firstInfo = c.order.findIndex((o) => o.startsWith("info:"));
  assert.ok(firstInfo > c.order.indexOf("mask:THE.GITHUB.JWT") && c.order.indexOf("mask:THE.GITHUB.JWT") >= 0);
  assert.ok(firstInfo > c.order.indexOf("mask:hvs.CLIENT_TOKEN") && c.order.indexOf("mask:hvs.CLIENT_TOKEN") >= 0);
  assertNoSecretsIn(c.order.filter((o) => !o.startsWith("mask:")).join("\n"), "logs");
  assertNoSecretsIn(c.summary.join(""), "summary");
  assert.match(c.summary.join(""), /not pinned/, "an unpinned run warns in the summary");
  assert.match(c.summary.join(""), /revoked ✅/);
});

test("digest with a pinned key (file) that matches: verified, no unpinned warning", async () => {
  const v = fakeVault();
  const c = fakeCore();
  await withEnv({ MODE: "digest", SUBJECT: D, SUBJECT_NAME: "x", PUBLIC_KEY: pemFile("pinned-a.pem", A.pem) }, () => run({ core: c.core, exec: fakeExec().exec }, { http: v.http }));
  assert.equal(c.failed(), "");
  assert.equal(c.out.verified, "true");
  assert.doesNotMatch(c.summary.join(""), /not pinned/);
  assert.match(c.summary.join(""), /the pinned public key/);
});

test("Review Focus 3 — two keys: Vault reports the pinned key but signs with another → verified=false, the step fails, token revoked", async () => {
  const v = fakeVault({ reportPem: A.pem, signWith: B.priv });
  const c = fakeCore();
  await withEnv({ MODE: "digest", SUBJECT: D, SUBJECT_NAME: "x", PUBLIC_KEY: pemFile("pinned-a2.pem", A.pem) }, () => run({ core: c.core, exec: fakeExec().exec }, { http: v.http }));
  assert.equal(c.out.verified, "false");
  assert.match(c.failed(), /did not verify with the pinned public key/);
  assert.equal(v.paths().at(-1), "POST /v1/auth/token/revoke-self");
});

test("pinned key ≠ Vault's key → refused before signing (no stray signature), verified=false, token revoked", async () => {
  const v = fakeVault({ reportPem: B.pem });
  const c = fakeCore();
  const x = fakeExec();
  await withEnv({ MODE: "cosign", SUBJECT: IMAGE, PUBLIC_KEY: pemFile("pinned-a3.pem", A.pem) }, () => run({ core: c.core, exec: x.exec }, { http: v.http }));
  assert.match(c.failed(), /pinned public key does not match transit\/keys\/planeodev-ci-images v2/);
  assert.equal(c.out.verified, "false");
  assert.ok(!v.paths().some((p) => p.includes("/sign/")));
  assert.ok(!x.calls.some((cl) => cl.args[0] === "sign"));
  assert.equal(v.paths().at(-1), "POST /v1/auth/token/revoke-self");
});

test("Review Focus 4 — a thrown Transit sign STILL revokes the token, and the step fails", async () => {
  const v = fakeVault({ signStatus: 403 });
  const c = fakeCore();
  await withEnv({ MODE: "digest", SUBJECT: D, SUBJECT_NAME: "x" }, () => run({ core: c.core, exec: fakeExec().exec }, { http: v.http }));
  assert.match(c.failed(), /transit\/sign\/planeodev-ci-images\/sha2-256 failed \(HTTP 403\)/);
  assert.equal(v.paths().at(-1), "POST /v1/auth/token/revoke-self");
  assert.match(c.summary.join(""), /revoked ✅/);
});

test("Review Focus 4 — a failed cosign sign STILL revokes the token", async () => {
  const v = fakeVault();
  const c = fakeCore();
  await withEnv({ MODE: "cosign", SUBJECT: IMAGE }, () => run({ core: c.core, exec: fakeExec({ fail: { sign: 1 }, stderr: { sign: "error: signing: transit 403" } }).exec }, { http: v.http }));
  assert.match(c.failed(), /cosign sign failed \(exit 1\) — see the step log/);
  assert.ok(c.order.some((l) => l.startsWith("warning:") && l.includes("error: signing: transit 403")), "stderr goes to the log");
  assert.doesNotMatch(c.summary.join(""), /transit 403/, "M5: cosign stderr never reaches the step summary");
  assert.equal(v.paths().at(-1), "POST /v1/auth/token/revoke-self");
});

test("Review Focus 2 — tlog: public on a private/internal repo is refused BEFORE any Vault call (no OIDC token, no HTTP)", async () => {
  for (const vis of ["private", "internal"]) {
    const v = fakeVault();
    const c = fakeCore();
    const x = fakeExec();
    await withEnv({ MODE: "cosign", SUBJECT: IMAGE, TLOG: "public", REPO_VISIBILITY: vis }, () => run({ core: c.core, exec: x.exec }, { http: v.http }));
    assert.match(c.failed(), /refused: tlog: public is refused on a (private|internal)/);
    assert.equal(v.calls.length, 0, "no Vault call");
    assert.equal(c.auds.length, 0, "no OIDC token requested");
    assert.equal(x.calls.length, 0, "no cosign");
    assert.match(c.summary.join(""), /not issued/);
  }
});

test("pull_request and a ref outside signing-refs are refused before any Vault call", async () => {
  for (const [vars, re] of [[{ EVENT_NAME: "pull_request" }, /pull_request events never sign/], [{ REF: "refs/heads/feature/x" }, /not a signing ref/]] as const) {
    const v = fakeVault();
    const c = fakeCore();
    await withEnv({ MODE: "digest", SUBJECT: D, SUBJECT_NAME: "x", ...vars }, () => run({ core: c.core, exec: fakeExec().exec }, { http: v.http }));
    assert.match(c.failed(), re);
    assert.equal(v.calls.length, 0);
    assert.equal(c.auds.length, 0);
  }
});

test("an exportable / plaintext-backup key is refused after the key read, before signing; token revoked", async () => {
  for (const flags of [{ exportable: true }, { allow_plaintext_backup: true }]) {
    const v = fakeVault({ keyFlags: flags });
    const c = fakeCore();
    await withEnv({ MODE: "digest", SUBJECT: D, SUBJECT_NAME: "x" }, () => run({ core: c.core, exec: fakeExec().exec }, { http: v.http }));
    assert.match(c.failed(), /can leave Vault/);
    assert.deepEqual(v.paths(), ["POST /v1/auth/github-jwt/login", "GET /v1/transit/keys/planeodev-ci-images", "POST /v1/auth/token/revoke-self"]);
  }
});

test("blob, tlog none: exact cosign argv (no secrets), VAULT_TOKEN only in the sign exec's env, verify-blob without it", async () => {
  const v = fakeVault();
  const c = fakeCore();
  const x = fakeExec({ stdout: { "sign-blob": "MEUCIQBLOBSIG==\n" } });
  await withEnv({ MODE: "blob", SUBJECT: BLOB, SUBJECT_NAME: "release.tar.gz" }, () => run({ core: c.core, exec: x.exec }, { http: v.http }));
  assert.equal(c.failed(), "");
  const bundle = join(TMP, "vault-transit-signer", "release.tar.gz.cosign-bundle.json");
  assert.deepEqual(x.calls.map((cl) => cl.args), [
    ["version", "--json"],
    ["sign-blob", "--yes", "--use-signing-config=false", "--tlog-upload=false", "--new-bundle-format=false", "--key", "hashivault://planeodev-ci-images", "--bundle", bundle, BLOB],
    ["verify-blob", "--key", join(TMP, "vault-transit-signer", "verify.pub"), "--bundle", bundle, "--insecure-ignore-tlog=true", "--new-bundle-format=false", BLOB],
  ]);
  const sign = x.calls[1];
  assert.equal(sign.env.VAULT_TOKEN, "hvs.CLIENT_TOKEN");
  assert.equal(sign.env.VAULT_ADDR, "https://vault.platform.example");
  assert.equal(sign.env.TRANSIT_SECRET_ENGINE_PATH, "transit");
  assert.equal(sign.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, undefined, "the OIDC request credential does not reach cosign");
  assert.deepEqual(Object.keys(sign.env).filter((k) => /^(INPUT_|ACTIONS_|GITHUB_)/.test(k)), [], "no runner / job credentials");
  assert.equal(x.calls[2].env.VAULT_TOKEN, undefined, "verify runs with the public key only");
  for (const cl of x.calls) assertNoSecretsIn(cl.args.join(" "), "argv");
  assert.equal(process.env.VAULT_TOKEN, undefined, "never exported to the job env");
  assert.equal(c.out["bundle-path"], bundle);
  assert.equal(c.out.signature, "MEUCIQBLOBSIG==");
  assert.equal(c.out.verified, "true");
  assert.equal(c.out["key-version"], "2");
  assert.equal(v.paths().at(-1), "POST /v1/auth/token/revoke-self");
});

test("blob, tlog private: --rekor-url on sign and verify; the tlog index is an output and linked in the summary", async () => {
  const v = fakeVault();
  const c = fakeCore();
  const x = fakeExec({ stderr: { "sign-blob": "Using payload from: x\ntlog entry created with index: 4711\n" } });
  await withEnv({ MODE: "blob", SUBJECT: BLOB, TLOG: "private", REKOR_URL: "https://rekor.internal.example", REPO_VISIBILITY: "private" }, () => run({ core: c.core, exec: x.exec }, { http: v.http }));
  assert.equal(c.failed(), "");
  const sign = x.calls[1].args;
  assert.deepEqual(sign.slice(0, 6), ["sign-blob", "--yes", "--use-signing-config=false", "--rekor-url", "https://rekor.internal.example", "--new-bundle-format=false"]);
  assert.ok(!sign.includes("--tlog-upload=false"));
  assert.ok(x.calls[2].args.includes("--rekor-url"));
  assert.ok(!x.calls[2].args.includes("--insecure-ignore-tlog=true"));
  assert.equal(c.out["tlog-index"], "4711");
  assert.match(c.summary.join(""), /https:\/\/rekor\.internal\.example\/api\/v1\/log\/entries\?logIndex=4711/);
});

test("cosign, tlog public (public repo): default Rekor (no --rekor-url, no --tlog-upload=false); sign + attest per predicate, verify + verify-attestation", async () => {
  const v = fakeVault();
  const c = fakeCore();
  const x = fakeExec({ stderr: { sign: "tlog entry created with index: 99\n" } });
  await withEnv({ MODE: "cosign", SUBJECT: `oci://${IMAGE}`, SUBJECT_NAME: "vote", TLOG: "public", ATTEST_PREDICATES: `spdxjson=${PRED}` }, () => run({ core: c.core, exec: x.exec }, { http: v.http }));
  assert.equal(c.failed(), "");
  const pub = join(TMP, "vault-transit-signer", "verify.pub");
  assert.deepEqual(x.calls.map((cl) => cl.args), [
    ["version", "--json"],
    ["sign", "--yes", "--use-signing-config=false", "--new-bundle-format=false", "--key", "hashivault://planeodev-ci-images", IMAGE],
    ["attest", "--yes", "--use-signing-config=false", "--new-bundle-format=false", "--key", "hashivault://planeodev-ci-images", "--type", "spdxjson", "--predicate", PRED, IMAGE],
    ["verify", "--key", pub, "--new-bundle-format=false", IMAGE],
    ["verify-attestation", "--key", pub, "--new-bundle-format=false", "--type", "spdxjson", IMAGE],
  ]);
  assert.equal(x.calls[1].env.VAULT_TOKEN, "hvs.CLIENT_TOKEN");
  assert.equal(x.calls[2].env.VAULT_TOKEN, "hvs.CLIENT_TOKEN");
  assert.equal(x.calls[3].env.VAULT_TOKEN, undefined);
  assert.equal(x.calls[4].env.VAULT_TOKEN, undefined);
  for (const cl of x.calls) assertNoSecretsIn(cl.args.join(" "), "argv");
  assert.equal(c.out["tlog-index"], "99");
  assert.match(c.summary.join(""), /search\.sigstore\.dev\/\?logIndex=99/);
});

test("Review Focus 3, cosign mode — two keys: Vault reports the pinned key A but the signature is B's → cosign verify with A fails, verified=false", async () => {
  const v = fakeVault({ reportPem: A.pem });
  const c = fakeCore();
  const pinnedFile = pemFile("pinned-a5.pem", A.pem);
  const x = fakeExec({ signedBy: B.pem });
  await withEnv({ MODE: "cosign", SUBJECT: IMAGE, PUBLIC_KEY: pinnedFile }, () => run({ core: c.core, exec: x.exec }, { http: v.http }));
  assert.equal(c.out.verified, "false");
  assert.match(c.failed(), /did not verify with the pinned public key/);
  const verify = x.calls.find((cl) => cl.args[0] === "verify")!;
  assert.equal(verify.keyFile, readFileSync(pinnedFile, "utf8"), "the verify key file holds exactly the pinned PEM");
  assert.equal(v.paths().at(-1), "POST /v1/auth/token/revoke-self");
});

test("cosign mode — the pinned PEM is exactly what verify reads, and the same key verifies", async () => {
  const pinnedPem = A.pem.replace(/\n/g, "\r\n") + "\n"; // a differently formatted copy of the same key
  const v = fakeVault({ reportPem: A.pem });
  const c = fakeCore();
  const x = fakeExec({ signedBy: A.pem });
  await withEnv({ MODE: "cosign", SUBJECT: IMAGE, PUBLIC_KEY: pemFile("pinned-a6.pem", pinnedPem) }, () => run({ core: c.core, exec: x.exec }, { http: v.http }));
  assert.equal(c.failed(), "");
  assert.equal(c.out.verified, "true");
  for (const cl of x.calls.filter((cl) => cl.args[0].startsWith("verify"))) assert.equal(cl.keyFile, pinnedPem, "byte for byte the pinned file, not Vault's PEM");
});

test("I2 — an unparseable cosign version with tlog public/private is refused before any Vault call", async () => {
  for (const [vars, version] of [[{ TLOG: "public" }, "garbage"], [{ TLOG: "private", REKOR_URL: "https://rekor.internal.example", REPO_VISIBILITY: "private" }, '{"gitVersion":"devel"}']] as const) {
    const v = fakeVault();
    const c = fakeCore();
    const x = fakeExec({ version });
    await withEnv({ MODE: "cosign", SUBJECT: IMAGE, ...vars }, () => run({ core: c.core, exec: x.exec }, { http: v.http }));
    assert.match(c.failed(), /cosign version unknown/);
    assert.equal(v.calls.length, 0);
    assert.equal(c.auds.length, 0);
    assert.deepEqual(x.calls.map((cl) => cl.args[0]), ["version"]);
  }
});

test("cosign: a pinned key the signature does not verify with → verified=false and the step fails", async () => {
  const v = fakeVault();
  const c = fakeCore();
  await withEnv({ MODE: "cosign", SUBJECT: IMAGE, PUBLIC_KEY: pemFile("pinned-a4.pem", A.pem) }, () =>
    run({ core: c.core, exec: fakeExec({ fail: { verify: 1 }, stderr: { verify: "Error: no matching signatures" } }).exec }, { http: v.http }));
  assert.equal(c.out.verified, "false");
  assert.match(c.failed(), /did not verify with the pinned public key/);
  assert.equal(v.paths().at(-1), "POST /v1/auth/token/revoke-self");
});

test("a private CA reaches cosign as a VAULT_CACERT file in the child env", async () => {
  const pem = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
  const v = fakeVault();
  const c = fakeCore();
  const x = fakeExec();
  await withEnv({ MODE: "cosign", SUBJECT: IMAGE, VAULT_CA_CERT: Buffer.from(pem).toString("base64") }, () => run({ core: c.core, exec: x.exec }, { http: v.http }));
  assert.equal(c.failed(), "");
  assert.equal(x.calls[1].env.VAULT_CACERT, join(TMP, "vault-transit-signer", "vault-ca.pem"));
  assert.equal(x.calls[1].env.VAULT_CA_CERT, undefined);
});

test("parseInputs: modes, digest-pinned images, blob path, predicates only for cosign, key name", () => {
  const base = { TRANSIT_KEY: "planeodev-ci-images", OWNER: "planeodev" };
  assert.throws(() => parseInputs({ ...base, MODE: "sbom" }), /mode must be/);
  assert.throws(() => parseInputs({ ...base, MODE: "cosign", SUBJECT: "ghcr.io/o/i:1.0" }), /pinned by digest/);
  assert.throws(() => parseInputs({ ...base, MODE: "cosign", SUBJECT: `ghcr.io/o/i@${D} --x` }), /pinned by digest/);
  assert.throws(() => parseInputs({ ...base, MODE: "digest", SUBJECT: "sha256:xyz", SUBJECT_NAME: "n" }), /subject-digest/);
  assert.throws(() => parseInputs({ ...base, MODE: "blob", SUBJECT: "" }), /file path/);
  assert.throws(() => parseInputs({ ...base, MODE: "blob", SUBJECT: "--output-signature=/tmp/x" }), /must not start with '-'/);
  assert.throws(() => parseInputs({ ...base, MODE: "blob", SUBJECT: "f", ATTEST_PREDICATES: "spdxjson=x" }), /only for mode cosign/);
  assert.throws(() => parseInputs({ MODE: "blob", SUBJECT: "f", TRANSIT_KEY: "../k", OWNER: "planeodev" }), /invalid transit-key/);
  assert.equal(parseInputs({ ...base, MODE: "cosign", SUBJECT: `oci://${IMAGE}` }).subject, IMAGE);
  assert.equal(parseInputs({ ...base, MODE: "blob", SUBJECT: "f" }).tlog, "none");
  assert.deepEqual(parsePredicates("cyclonedx=a.json, spdxjson=b.json\nhttps://example.com/p/v1=c.json"), [
    { type: "cyclonedx", file: "a.json" }, { type: "spdxjson", file: "b.json" }, { type: "https://example.com/p/v1", file: "c.json" }]);
  assert.throws(() => parsePredicates("nofile"), /<type>=<file>/);
});

test("loadPublicKey: a file or an https URL, must be a PEM public key; sameKey compares SPKI", async () => {
  assert.ok(sameKey(await loadPublicKey(pemFile("k.pem", A.pem)), A.pem));
  assert.ok(sameKey(await loadPublicKey("https://raw.githubusercontent.com/o/r/0123456789abcdef0123456789abcdef01234567/.github/keys/k.pub", async () => A.pem), A.pem));
  // M7: a moving URL (branch / tag / no ref) is not a trust anchor
  for (const u of ["https://example.com/k.pem", "https://raw.githubusercontent.com/o/r/main/.github/keys/k.pub", "https://raw.githubusercontent.com/o/r/v1.0.0/k.pub", "https://example.com/0123456789abcdef0123456789abcdef01234567/k.pem?x=1"])
    await assert.rejects(loadPublicKey(u, async () => A.pem), /pinned to a commit|query/, u);
  await assert.rejects(loadPublicKey("http://example.com/k.pem", async () => A.pem), /https/);
  await assert.rejects(loadPublicKey(pemFile("bad.pem", "not a key")), /not a PEM public key/);
  await assert.rejects(loadPublicKey(join(TMP, "missing.pem")), /does not exist/);
  assert.equal(sameKey(A.pem, B.pem), false);
  assert.equal(sameKey(A.pem, "garbage"), false);
});

test("helpers: cosignEnv strips tokens unless asked, argv builders, tlogIndex", () => {
  const e = cosignEnv({ PATH: "/bin", VAULT_TOKEN: "leaked", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "t" }, null, "transit", "");
  assert.deepEqual(e, { PATH: "/bin" });
  // M1 — the allow-list
  const runner = {
    PATH: "/bin", HOME: "/home/runner", TMPDIR: "/tmp", DOCKER_CONFIG: "/d", HTTPS_PROXY: "http://p", no_proxy: "localhost",
    SIGSTORE_REKOR_PUBLIC_KEY: "/rk.pem", COSIGN_REPOSITORY: "ghcr.io/o/sigs", COSIGN_EXPERIMENTAL: "1",
    COSIGN_PASSWORD: "pw", "INPUT_GITHUB-TOKEN": "ghs_x", INPUT_SCRIPT: "s", ACTIONS_RUNTIME_TOKEN: "rt", ACTIONS_RESULTS_URL: "u",
    ACTIONS_ID_TOKEN_REQUEST_URL: "u", GITHUB_TOKEN: "ghs_y", VAULT_ADDR: "https://other", VAULT_TOKEN: "caller", VAULT_CACERT: "/x", VAULT_NAMESPACE: "n",
    RUNNER_TEMP: "/rt", NODE_OPTIONS: "--require x", AWS_SECRET_ACCESS_KEY: "aws",
  };
  assert.deepEqual(cosignEnv(runner, null, "transit", ""), {
    PATH: "/bin", HOME: "/home/runner", TMPDIR: "/tmp", DOCKER_CONFIG: "/d", HTTPS_PROXY: "http://p", no_proxy: "localhost",
    SIGSTORE_REKOR_PUBLIC_KEY: "/rk.pem", COSIGN_REPOSITORY: "ghcr.io/o/sigs", COSIGN_EXPERIMENTAL: "1",
  });
  const signing = cosignEnv(runner, { url: "https://v", token: "tok" }, "transit", "");
  assert.equal(signing.VAULT_TOKEN, "tok");
  assert.equal(signing.VAULT_ADDR, "https://v");
  assert.equal(signing.VAULT_CACERT, undefined, "a caller's VAULT_* never passes");
  for (const k of ["COSIGN_PASSWORD", "INPUT_GITHUB-TOKEN", "ACTIONS_RUNTIME_TOKEN", "GITHUB_TOKEN"]) assert.equal(cosignEnvAllowed(k), false, k);
  const w = cosignEnv({ PATH: "/bin" }, { url: "https://v", token: "tok", namespace: "ns" }, "transit-x", "/ca.pem");
  assert.deepEqual(w, { PATH: "/bin", VAULT_ADDR: "https://v", VAULT_TOKEN: "tok", TRANSIT_SECRET_ENGINE_PATH: "transit-x", VAULT_NAMESPACE: "ns", VAULT_CACERT: "/ca.pem" });
  const i = parseInputs({ MODE: "cosign", SUBJECT: IMAGE, TRANSIT_KEY: "planeodev-ci-images", TLOG: "none", OWNER: "planeodev" });
  assert.deepEqual(signArgs(i, 2, ""), [["sign", "--yes", "--tlog-upload=false", "--key", "hashivault://planeodev-ci-images", IMAGE]]);
  assert.deepEqual(verifyArgs(i, 2, "/p.pub", ""), [["verify", "--key", "/p.pub", "--insecure-ignore-tlog=true", IMAGE]]);
  assert.equal(tlogIndex("tlog entry created with index: 12"), "12");
  assert.equal(tlogIndex("nothing"), "");
});

// ── mode manual (C1): the provenance key comes from Vault; builders are an allow-list; the manual key needs the guard
const C = keyPair();
const MANUAL = {
  MODE: "cosign", SUBJECT: IMAGE, TRANSIT_KEY: "planeodev-manual-sign", VAULT_ROLE: "gha-planeodev-manual-signer",
  VAULT_TRANSIT_SIGN_REUSABLE: "manual", MANUAL_PROVENANCE: "cosign", EVENT_NAME: "workflow_dispatch",
};
const MV = () => fakeVault({ extraKeys: { "planeodev-manual-sign": B.pem } });

test("manual: provenance verified with the CI key READ FROM VAULT (same login), then the manual key signs", async () => {
  const v = MV();
  const c = fakeCore();
  const files: Record<string, string>[] = [];
  const x = fakeExec({ attestedBy: A.pem, signedBy: B.pem, files });
  await withEnv(MANUAL, () => run({ core: c.core, exec: x.exec }, { http: v.http }));
  assert.equal(c.failed(), "");
  assert.deepEqual(v.paths(), ["POST /v1/auth/github-jwt/login", "GET /v1/transit/keys/planeodev-manual-sign", "GET /v1/transit/keys/planeodev-ci-images", "POST /v1/auth/token/revoke-self"]);
  const ops = x.calls.map((cl) => cl.args[0]);
  assert.deepEqual(ops, ["version", "verify-attestation", "sign", "verify"], "the provenance check runs before anything is signed");
  assert.ok(sameKey(files[0].key, A.pem), "the CI key's public half from Vault, not a caller input");
  assert.match(files[0].policy, /docker-multiarch-cicd\\\\.yaml@/);
  assert.equal(x.calls[1].env.VAULT_TOKEN, undefined, "no Vault token in the provenance exec");
  assert.ok(x.calls[2].args.includes("hashivault://planeodev-manual-sign"));
  assert.match(c.summary.join(""), /provenance \(mode manual\) \| ✅ built by/);
});

test("manual: an attestation made with a foreign key is refused — nothing is signed, the token is revoked", async () => {
  const v = MV();
  const c = fakeCore();
  const x = fakeExec({ attestedBy: C.pem, signedBy: B.pem });
  await withEnv(MANUAL, () => run({ core: c.core, exec: x.exec }, { http: v.http }));
  assert.match(c.failed(), /does not carry the provenance \(cosign\) of an allowed builder/);
  assert.equal(x.calls.filter((cl) => cl.args[0] === "verify-attestation").length, 3, "each allowed builder is tried");
  assert.ok(!x.calls.some((cl) => cl.args[0] === "sign"));
  assert.ok(v.paths().includes("POST /v1/auth/token/revoke-self"));
  assert.doesNotMatch(c.summary.join(""), /none of the attestations/, "stderr stays in the log");
});

test("manual: signer-workflows may narrow the builder list, never widen it", async () => {
  const one = "ohanalabs-ai/github-platform/.github/workflows/oci-build-cicd.yaml";
  const v = MV();
  const c = fakeCore();
  const files: Record<string, string>[] = [];
  const x = fakeExec({ attestedBy: C.pem, files });
  await withEnv({ ...MANUAL, MANUAL_SIGNER_WORKFLOWS: one }, () => run({ core: c.core, exec: x.exec }, { http: v.http }));
  assert.equal(files.length, 1);
  assert.match(files[0].policy, /oci-build-cicd/);
  for (const wf of ["evil/repo/.github/workflows/docker-multiarch-cicd.yaml", `${one},planeodev/x/.github/workflows/build.yaml`, "ohanalabs-ai/github-platform/.github/workflows/vault-transit-sign.yaml"]) {
    const w = MV();
    const d = fakeCore();
    const y = fakeExec();
    await withEnv({ ...MANUAL, MANUAL_SIGNER_WORKFLOWS: wf }, () => run({ core: d.core, exec: y.exec }, { http: w.http }));
    assert.match(d.failed(), /not one of our builder reusables/, wf);
    assert.equal(w.calls.length, 0, `${wf}: refused before any Vault call`);
  }
});

test("manual: the manual key without the reusable's guard, the guard with another key, or a non-dispatch event are refused before Vault", async () => {
  const cases: [Record<string, string>, RegExp][] = [
    [{ VAULT_TRANSIT_SIGN_REUSABLE: "" }, /is a manual-sign key: only vault-transit-sign.yaml mode manual/],
    [{ VAULT_TRANSIT_SIGN_REUSABLE: "", EVENT_NAME: "push", MODE: "blob", SUBJECT: BLOB }, /is a manual-sign key/],
    [{ TRANSIT_KEY: "planeodev-ci-images" }, /mode manual signs with planeodev-manual-sign only/],
    [{ EVENT_NAME: "push" }, /dispatched by hand/],
    [{ MANUAL_PROVENANCE: "" }, /manual-provenance: cosign \| github/],
    [{ MANUAL_PROVENANCE: "cosign", MODE: "blob", SUBJECT: BLOB }, /provenance github for a file/],
    [{ MODE: "digest", SUBJECT: D, SUBJECT_NAME: "x" }, /not digest/],
  ];
  for (const [vars, re] of cases) {
    const v = MV();
    const c = fakeCore();
    const x = fakeExec();
    await withEnv({ ...MANUAL, ...vars }, () => run({ core: c.core, exec: x.exec }, { http: v.http }));
    assert.match(c.failed(), re, JSON.stringify(vars));
    assert.equal(v.calls.length, 0, `${JSON.stringify(vars)}: no Vault call`);
    assert.ok(!x.calls.some((cl) => cl.args[0] === "sign" || cl.args[0] === "sign-blob"));
  }
});

test("manual: provenance github — gh gets GH_TOKEN in its own env only, tries each builder, then the manual key signs the blob", async () => {
  const v = MV();
  const c = fakeCore();
  const calls: { cmd: string; args: string[]; env: Record<string, string> }[] = [];
  const exec = {
    getExecOutput: async (cmd: string, args: string[] = [], opts: { env?: Record<string, string> } = {}) => {
      calls.push({ cmd, args, env: opts.env ?? {} });
      if (args[0] === "version") return { exitCode: 0, stdout: '{"gitVersion":"v3.1.3"}', stderr: "" };
      if (cmd === "gh") return { exitCode: args.includes("ohanalabs-ai/github-platform/.github/workflows/oci-build-cicd.yaml") ? 0 : 1, stdout: "", stderr: "no attestation" };
      if (args[0] === "verify-blob") return { exitCode: sameKey(readFileSync(args[args.indexOf("--key") + 1], "utf8"), B.pem) ? 0 : 1, stdout: "", stderr: "" };
      return { exitCode: 0, stdout: "MEUCIQ==", stderr: "" };
    },
  };
  await withEnv({ ...MANUAL, MODE: "blob", SUBJECT: BLOB, MANUAL_PROVENANCE: "github", GH_TOKEN: "ghs_job" }, () => run({ core: c.core, exec }, { http: v.http }));
  assert.equal(c.failed(), "");
  const gh = calls.filter((cl) => cl.cmd === "gh");
  assert.equal(gh.length, 2, "docker-multiarch failed, oci-build matched");
  for (const g of gh) {
    assert.equal(g.env.GH_TOKEN, "ghs_job");
    assert.equal(g.env.VAULT_TOKEN, undefined);
    assert.ok(!g.args.join(" ").includes("ghs_job"));
  }
  const sb = calls.find((cl) => cl.args[0] === "sign-blob")!;
  assert.equal(sb.env.GH_TOKEN, undefined, "the GitHub token never reaches cosign");
  assert.ok(sb.args.includes("hashivault://planeodev-manual-sign"));
  assert.ok(calls.indexOf(gh[1]) < calls.indexOf(sb));
});

// ── I1: key confusion — provenance types refused in attest-predicates; a per-mode key allow-list
test("attest-predicates: every provenance predicate type is refused (provenance comes only from docker/attest)", async () => {
  for (const t of ["slsaprovenance", "slsaprovenance02", "slsaprovenance1", "SLSAProvenance1", "https://slsa.dev/provenance/v0.2", "https://slsa.dev/provenance/v1", "http://slsa.dev/provenance/v1"]) {
    assert.throws(() => parsePredicates(`${t}=p.json`), /is provenance: provenance comes only from actions\/docker\/attest/, t);
    const v = fakeVault();
    const c = fakeCore();
    const x = fakeExec();
    await withEnv({ MODE: "cosign", SUBJECT: IMAGE, ATTEST_PREDICATES: `spdxjson=${PRED},${t}=${PRED}` }, () => run({ core: c.core, exec: x.exec }, { http: v.http }));
    assert.match(c.failed(), /is provenance/, t);
    assert.equal(v.calls.length, 0, `${t}: refused before any Vault call`);
    assert.equal(x.calls.length, 0);
  }
  for (const t of ["spdxjson", "cyclonedx", "vuln", "https://slsa.dev/verification_summary/v1", "https://example.com/slsa.dev/provenance/v1"])
    assert.equal(parsePredicates(`${t}=p.json`).length, 1, t);
});

test("key allow-list: CI modes take <owner>-ci-images | <owner>-mirror-images only; mode manual <owner>-manual-sign only", async () => {
  const ok: Record<string, string>[] = [
    { MODE: "digest", SUBJECT: D, SUBJECT_NAME: "x", TRANSIT_KEY: "planeodev-ci-images" },
    { MODE: "blob", SUBJECT: "f", TRANSIT_KEY: "planeodev-mirror-images" },
    { MODE: "cosign", SUBJECT: IMAGE, TRANSIT_KEY: "" }, // default → <owner>-ci-images
    { MODE: "cosign", SUBJECT: IMAGE, TRANSIT_KEY: "PlaneoDev-ci-images".toLowerCase(), OWNER: "PlaneoDev" },
    { MODE: "cosign", SUBJECT: IMAGE, TRANSIT_KEY: "planeodev-manual-sign", VAULT_TRANSIT_SIGN_REUSABLE: "manual", MANUAL_PROVENANCE: "cosign" },
  ];
  for (const vars of ok) assert.doesNotThrow(() => parseInputs({ OWNER: "planeodev", ...vars }), JSON.stringify(vars));
  assert.equal(parseInputs({ OWNER: "planeodev", MODE: "cosign", SUBJECT: IMAGE }).transitKey, "planeodev-ci-images");
  const refused: [Record<string, string>, RegExp][] = [
    [{ MODE: "cosign", SUBJECT: IMAGE, TRANSIT_KEY: "other-ci-images" }, /is not allowed/],
    [{ MODE: "digest", SUBJECT: D, SUBJECT_NAME: "x", TRANSIT_KEY: "planeodev-release" }, /is not allowed/],
    [{ MODE: "blob", SUBJECT: "f", TRANSIT_KEY: "planeodev-ci-images-2" }, /is not allowed/],
    [{ MODE: "blob", SUBJECT: "f", TRANSIT_KEY: "planeodev-manual-sign" }, /is a manual-sign key/],
    [{ MODE: "cosign", SUBJECT: IMAGE, TRANSIT_KEY: "planeodev-mirror-images", VAULT_TRANSIT_SIGN_REUSABLE: "manual", MANUAL_PROVENANCE: "cosign" }, /signs with planeodev-manual-sign only/],
    [{ MODE: "cosign", SUBJECT: IMAGE, TRANSIT_KEY: "other-manual-sign", VAULT_TRANSIT_SIGN_REUSABLE: "manual", MANUAL_PROVENANCE: "cosign" }, /signs with planeodev-manual-sign only/],
  ];
  for (const [vars, re] of refused) assert.throws(() => parseInputs({ OWNER: "planeodev", ...vars }), re, JSON.stringify(vars));
  // and in a run: refused before any Vault call
  const v = fakeVault();
  const c = fakeCore();
  await withEnv({ MODE: "digest", SUBJECT: D, SUBJECT_NAME: "x", TRANSIT_KEY: "planeodev-release" }, () => run({ core: c.core, exec: fakeExec().exec }, { http: v.http }));
  assert.match(c.failed(), /is not allowed/);
  assert.equal(v.calls.length, 0);
});
