// 🧪 Live fixture for .github/workflows/vault-selftest.yaml (ported from PR 43's actions/vault/selftest.ts onto the
// shared client). It configures a THROWAWAY dev-mode Vault (a service container on the runner, root token per run)
// the way a tenant is configured, so the signer and rotate-secret run against a REAL Vault with REAL GitHub OIDC
// tokens. No Planeo infrastructure is touched.
//
//   STEP=setup     auth/github-selftest (jwt → GitHub's issuer)
//                  role selftest-ok     bound to THIS repository_id + repository_owner_id + event_name, aud SELFTEST_AUD
//                  role selftest-other  bound to repository_id 1 (the confused-deputy negative)
//                  transit key <owner>-ci-images  ecdsa-p256, exportable=false, allow_plaintext_backup=false (the
//                    name the signer's key allow-list accepts; the dev Vault is throwaway, no real key is touched)
//                  kv-v2 at selftest/, policy selftest = sign + read that key, rw selftest/data/rotate/*
//                  → writes the key's public PEM to $RUNNER_TEMP/<owner>-ci-images.pub (output public-key-file:
//                    the "pinned" key the signer steps verify with)
//   STEP=negative  selftest-other must refuse this job's token
//   STEP=policy    the signer refuses tlog: public for a (simulated) private repository BEFORE any Vault call
//
// env: VAULT_URL, VAULT_ROOT_TOKEN (setup), SELFTEST_AUD, STEP, RUNNER_TEMP, OWNER (github.repository_owner)
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Vault, VaultError, type Http } from "./client.ts";

/** The dev Vault's transit key: `<owner>-ci-images`, a name the signer's per-mode key allow-list accepts. */
export const selftestKey = (owner: string): string => {
  const o = (owner || "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(o)) throw new Error(`invalid OWNER ${JSON.stringify(owner)}`);
  return `${o}-ci-images`;
};
export const AUTH = "github-selftest";

export function selftestPolicy(KEY: string): string {
  return [
    `path "transit/sign/${KEY}" { capabilities = ["update"] }`,
    `path "transit/sign/${KEY}/*" { capabilities = ["update"] }`,
    `path "transit/keys/${KEY}" { capabilities = ["read"] }`,
    'path "selftest/data/rotate/*" { capabilities = ["create", "read", "update"] }',
  ].join("\n");
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function boundClaims(payload: any): Record<string, unknown> {
  const claims = {
    repository_id: String(payload?.repository?.id ?? ""),
    repository_owner_id: String(payload?.repository?.owner?.id ?? ""),
    event_name: ["pull_request", "push", "workflow_dispatch"],
  };
  if (!claims.repository_id || !claims.repository_owner_id) throw new Error("no repository id in the event payload");
  return claims;
}

export function roleBody(aud: string, bound: Record<string, unknown>): Record<string, unknown> {
  if (!aud) throw new Error("SELFTEST_AUD is required");
  return {
    role_type: "jwt",
    bound_audiences: [aud],
    bound_claims: bound,
    user_claim: "repository_id",
    claim_mappings: { repository: "repository", ref: "ref", workflow_ref: "workflow_ref", run_id: "run_id" },
    token_policies: ["selftest"],
    token_ttl: "5m",
    token_max_ttl: "5m",
  };
}

async function root(http: Http, method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
  const r = await http({
    method, url: `${(process.env.VAULT_URL || "").replace(/\/+$/, "")}/v1/${path}`,
    headers: { "X-Vault-Token": process.env.VAULT_ROOT_TOKEN || "", "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (r.status < 200 || r.status >= 300) throw new Error(`${method} ${path}: HTTP ${r.status} ${JSON.stringify(r.json).slice(0, 300)}`);
  return r.json;
}

const fetchHttp: Http = async (req) => {
  const r = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body });
  const t = await r.text();
  let json: unknown = null;
  try { json = t ? JSON.parse(t) : null; } catch { /* not JSON */ }
  return { status: r.status, json };
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default async function run({ core, exec, context }: { core: any; exec?: any; context: any }, http: Http = fetchHttp): Promise<void> {
  const env = process.env;
  const aud = env.SELFTEST_AUD || "";
  const step = env.STEP || "setup";

  if (step === "negative") {
    const v = new Vault(env.VAULT_URL || "", { http, allowHttp: true, onToken: (t) => core.setSecret(t) });
    const jwt = await core.getIDToken(aud);
    core.setSecret(jwt);
    try {
      await v.login(AUTH, "selftest-other", jwt);
    } catch (e) {
      if (e instanceof VaultError && (e.status === 400 || e.status === 403)) {
        core.info(`✅ a role bound to another repository_id refused this job's token: ${e.message}`);
        await core.summary.addRaw("### 🚫 confused deputy\n\n✅ a role bound to another `repository_id` refused this job's OIDC token.\n", true).write();
        return;
      }
      throw e;
    }
    await v.revokeSelf().catch(() => undefined);
    throw new Error("❌ selftest-other accepted a token from a different repository_id — the bound claims do not bind");
  }

  if (step === "policy") {
    // the signer itself, with a simulated private repository asking for the public Rekor
    const { default: sign } = await import("../../../build/signer/vault-transit/sign.ts");
    let calls = 0;
    let oidc = 0;
    let failed = "";
    const counting: Http = async (req) => { calls++; return http(req); };
    const c = {
      ...core,
      getIDToken: async (a?: string) => { oidc++; return core.getIDToken(a); },
      setFailed: (m: string) => { failed = m; },
      setOutput: () => {},
    };
    const saved = { ...env };
    Object.assign(process.env, { MODE: "blob", SUBJECT: env.GITHUB_EVENT_PATH || "/etc/hostname", TLOG: "public", REPO_VISIBILITY: "private", EVENT_NAME: "push", REF: "refs/heads/main", SIGNING_REFS: "main" });
    try {
      await sign({ core: c, exec }, { http: counting });
    } finally {
      for (const k of ["MODE", "SUBJECT", "TLOG", "REPO_VISIBILITY", "EVENT_NAME", "REF", "SIGNING_REFS"]) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    }
    if (!/tlog: public is refused on a private/.test(failed)) throw new Error(`❌ expected a tlog refusal, got ${JSON.stringify(failed)}`);
    if (calls || oidc) throw new Error(`❌ the refusal came after ${calls} Vault call(s) / ${oidc} OIDC request(s) — it must come first`);
    core.info(`✅ tlog: public refused for a private repository before any Vault call: ${failed}`);
    return;
  }

  // M2: the dev root token is predictable (selftest-<run_id>-<attempt>) and only for this throwaway Vault; mask it anyway
  if (env.VAULT_ROOT_TOKEN) core.setSecret(env.VAULT_ROOT_TOKEN);
  const KEY = selftestKey(env.OWNER || context?.payload?.repository?.owner?.login || "");
  await root(http, "POST", `sys/auth/${AUTH}`, { type: "jwt" });
  await root(http, "POST", `auth/${AUTH}/config`, { oidc_discovery_url: "https://token.actions.githubusercontent.com", bound_issuer: "https://token.actions.githubusercontent.com" });
  await root(http, "POST", "sys/mounts/transit", { type: "transit" });
  await root(http, "POST", `transit/keys/${KEY}`, { type: "ecdsa-p256", exportable: false, allow_plaintext_backup: false });
  await root(http, "POST", "sys/mounts/selftest", { type: "kv", options: { version: "2" } });
  await root(http, "POST", "sys/policies/acl/selftest", { policy: selftestPolicy(KEY) });
  const claims = boundClaims(context.payload);
  await root(http, "POST", `auth/${AUTH}/role/selftest-ok`, roleBody(aud, claims));
  await root(http, "POST", `auth/${AUTH}/role/selftest-other`, roleBody(aud, { ...claims, repository_id: "1" }));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const k = (await root(http, "GET", `transit/keys/${KEY}`)) as any;
  const pem = k?.data?.keys?.["1"]?.public_key || "";
  if (!pem.includes("BEGIN PUBLIC KEY")) throw new Error("the dev Vault returned no public key for the transit key");
  const file = join(env.RUNNER_TEMP || tmpdir(), `${KEY}.pub`);
  writeFileSync(file, pem);
  core.setOutput("public-key-file", file);
  core.info(`dev Vault configured: role selftest-ok bound to repository_id=${claims.repository_id} owner_id=${claims.repository_owner_id}, aud=${aud}; pinned key → ${file}`);
}
