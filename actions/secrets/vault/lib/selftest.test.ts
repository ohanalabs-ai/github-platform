// node --test actions/secrets/vault/lib/selftest.test.ts — the vault-selftest fixture against a fake Vault.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import run, { boundClaims, roleBody, selftestPolicy } from "./selftest.ts";
import type { Http, HttpRequest } from "./client.ts";

function fakeCore() {
  const out: Record<string, string> = {};
  const logs: string[] = [];
  let failed = "";
  let oidc = 0;
  const masked: string[] = [];
  return {
    out, logs, masked, failed: () => failed, oidc: () => oidc,
    core: {
      getIDToken: async () => { oidc++; return "JWT"; }, setSecret: (v: string) => { masked.push(v); }, info: (m: string) => logs.push(m), warning: (m: string) => logs.push(m),
      setOutput: (k: string, v: string) => { out[k] = v; }, setFailed: (m: string) => { failed = m; },
      summary: { addRaw: () => ({ write: async () => undefined }) },
    },
  };
}
async function withEnv(vars: Record<string, string>, fn: () => Promise<void>) {
  const keys = Object.keys(vars);
  const saved: Record<string, string | undefined> = {};
  for (const k of keys) saved[k] = process.env[k];
  Object.assign(process.env, vars);
  try { await fn(); } finally { for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
}
const payload = { repository: { id: 123, owner: { id: 456 } } };

test("pure parts: claims bound to this repository + owner; the role and the policy", () => {
  assert.deepEqual(boundClaims(payload), { repository_id: "123", repository_owner_id: "456", event_name: ["pull_request", "push", "workflow_dispatch"] });
  assert.throws(() => boundClaims({}), /no repository id/);
  const r = roleBody("aud-x", { repository_id: "1" });
  assert.deepEqual(r.bound_audiences, ["aud-x"]);
  assert.equal(r.user_claim, "repository_id");
  assert.throws(() => roleBody("", {}), /SELFTEST_AUD/);
  assert.match(selftestPolicy("ohanalabs-ai-ci-images"), /transit\/sign\/ohanalabs-ai-ci-images\/\*/);
  assert.doesNotMatch(selftestPolicy(), /transit\/verify|export/);
});

test("setup: mounts, key (non-exportable), roles, and the pinned public key file", async () => {
  const calls: HttpRequest[] = [];
  const http: Http = async (req) => {
    calls.push(req);
    if (req.method === "GET") return { status: 200, json: { data: { keys: { "1": { public_key: "-----BEGIN PUBLIC KEY-----\nX\n-----END PUBLIC KEY-----\n" } } } } };
    return { status: 204, json: null };
  };
  const c = fakeCore();
  const tmp = mkdtempSync(join(tmpdir(), "selftest-"));
  await withEnv({ STEP: "setup", VAULT_URL: "http://127.0.0.1:8200", VAULT_ROOT_TOKEN: "root", SELFTEST_AUD: "aud", RUNNER_TEMP: tmp, OWNER: "OhanaLabs-AI" }, () => run({ core: c.core, context: { payload } }, http));
  const paths = calls.map((x) => `${x.method} ${new URL(x.url).pathname}`);
  assert.ok(paths.includes("POST /v1/transit/keys/ohanalabs-ai-ci-images"));
  assert.deepEqual(JSON.parse(calls.find((x) => x.url.endsWith("/transit/keys/ohanalabs-ai-ci-images") && x.method === "POST")!.body!), { type: "ecdsa-p256", exportable: false, allow_plaintext_backup: false });
  assert.equal(JSON.parse(calls.find((x) => x.url.endsWith("/role/selftest-other"))!.body!).bound_claims.repository_id, "1");
  assert.equal(c.out["public-key-file"], join(tmp, "ohanalabs-ai-ci-images.pub"));
  assert.match(readFileSync(c.out["public-key-file"], "utf8"), /BEGIN PUBLIC KEY/);
  assert.deepEqual(c.masked, ["root"], "M2: the dev root token is masked");
});

test("negative: a refused login passes; an accepted one fails the self-test", async () => {
  const c = fakeCore();
  await withEnv({ STEP: "negative", VAULT_URL: "http://127.0.0.1:8200", SELFTEST_AUD: "aud" }, () =>
    run({ core: c.core, context: {} }, async () => ({ status: 400, json: { errors: ["error validating claims: claim \"repository_id\" does not match"] } })));
  assert.ok(c.logs.some((l) => l.includes("refused this job's token")));
  await assert.rejects(withEnv({ STEP: "negative", VAULT_URL: "http://127.0.0.1:8200", SELFTEST_AUD: "aud" }, () =>
    run({ core: fakeCore().core, context: {} }, async (req) => (req.url.endsWith("/login") ? { status: 200, json: { auth: { client_token: "t" } } } : { status: 204, json: null }))), /do not bind/);
});

test("policy: the signer refuses tlog: public for a simulated private repo with no Vault call and no OIDC request", async () => {
  const c = fakeCore();
  let calls = 0;
  await withEnv({ STEP: "policy", VAULT_URL: "http://127.0.0.1:8200", VAULT_ROLE: "selftest-ok", TRANSIT_KEY: "ohanalabs-ai-ci-images", OWNER: "ohanalabs-ai" }, () =>
    run({ core: c.core, exec: { getExecOutput: async () => ({ exitCode: 0, stdout: "", stderr: "" }) }, context: {} }, async () => { calls++; return { status: 500, json: null }; }));
  assert.equal(calls, 0);
  assert.equal(c.oidc(), 0);
  assert.ok(c.logs.some((l) => l.includes("refused for a private repository before any Vault call")));
});
