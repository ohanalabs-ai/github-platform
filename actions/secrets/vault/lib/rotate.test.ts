// node --test actions/secrets/vault/lib/rotate.test.ts — ported from PR 43's vault.test.ts (rotate part); a fake
// Vault (injected Http), no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import run, { dispatchPayload, generate, nextRecord, parseRepo, summaryMarkdown } from "./rotate.ts";
import type { Http, HttpRequest } from "./client.ts";

const REC = "/v1/kv/data/customers/acme-prd/ci/app-token";
type Route = (req: HttpRequest) => { status: number; json: unknown };
function fakeVault(routes: Record<string, Route>) {
  const calls: HttpRequest[] = [];
  const http: Http = async (req) => {
    calls.push(req);
    const p = `${req.method} ${new URL(req.url).pathname}`;
    if (routes[p]) return routes[p](req);
    if (p === "POST /v1/auth/github-jwt/login") return { status: 200, json: { auth: { client_token: "hvs.ROTATOR", lease_duration: 600, policies: ["default"] } } };
    if (p === "POST /v1/auth/token/revoke-self") return { status: 204, json: null };
    return { status: 404, json: { errors: [] } };
  };
  return { http, calls, paths: () => calls.map((c) => `${c.method} ${new URL(c.url).pathname}`) };
}

function fakeCore() {
  const masked: string[] = [];
  const logs: string[] = [];
  const out: Record<string, string> = {};
  const summary: string[] = [];
  let failed = "";
  const core = {
    getIDToken: async () => "THE_JWT",
    setSecret: (s: string) => { masked.push(s); },
    setOutput: (k: string, v: string | number) => { out[k] = String(v); },
    setFailed: (m: string) => { failed = m; },
    info: (m: string) => { logs.push(m); },
    warning: (m: string) => { logs.push(m); },
    summary: { addRaw: (t: string) => { summary.push(t); return { write: async () => undefined }; } },
  };
  return { core, masked, logs, out, summary, failed: () => failed };
}

const KEYS = ["VAULT_URL", "VAULT_ROLE", "VAULT_AUTH_PATH", "VAULT_AUDIENCE", "VAULT_CA_CERT", "KV_MOUNT", "SECRET_PATH", "FIELD", "SOURCE", "LENGTH", "ENCODING", "NEW_VALUE", "KEEP_FIELDS", "DISPATCH_REPOSITORY", "DISPATCH_EVENT"];
async function withEnv(vars: Record<string, string>, fn: () => Promise<void>) {
  const saved: Record<string, string | undefined> = {};
  for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  Object.assign(process.env, { VAULT_URL: "https://vault.example.com", VAULT_ROLE: "acme-rotator", KV_MOUNT: "kv", SECRET_PATH: "customers/acme-prd/ci/app-token" }, vars);
  try { await fn(); } finally { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
}

test("generate: length bounds and encodings", () => {
  assert.equal(Buffer.from(generate(32, "base64"), "base64").length, 32);
  assert.equal(generate(16, "hex").length, 32);
  assert.match(generate(24, "base64url"), /^[A-Za-z0-9_-]+$/);
  assert.notEqual(generate(32, "hex"), generate(32, "hex"));
  assert.throws(() => generate(8, "hex"), /\[16, 1024\]/);
  assert.throws(() => generate(2048, "hex"), /\[16, 1024\]/);
  assert.throws(() => generate(32, "utf8"), /encoding/);
});

test("nextRecord keeps the other fields unless told not to; validates the field name", () => {
  assert.deepEqual(nextRecord({ token: "old", user: "svc" }, "token", "new", true), { token: "new", user: "svc" });
  assert.deepEqual(nextRecord({ token: "old", user: "svc" }, "token", "new", false), { token: "new" });
  assert.deepEqual(nextRecord(undefined, "token", "new", true), { token: "new" });
  assert.throws(() => nextRecord({}, "a b", "v", true), /field/);
});

test("parseRepo and dispatchPayload (path + version only)", () => {
  assert.deepEqual(parseRepo("acme/app"), ["acme", "app"]);
  assert.throws(() => parseRepo("acme"), /owner\/name/);
  assert.throws(() => parseRepo("acme/app/x"), /owner\/name/);
  assert.deepEqual(dispatchPayload("kv", "a/b", 5), { path: "kv/a/b", version: 5 });
});

test("rotate end to end: read v4 → CAS write on 4 → v5; old and new values masked, never output, logged or dispatched", async () => {
  let written: { options: { cas: number }; data: Record<string, string> } | undefined;
  const v = fakeVault({
    [`GET ${REC}`]: () => ({ status: 200, json: { data: { data: { token: "OLD_SECRET", user: "svc" }, metadata: { version: 4 } } } }),
    [`POST ${REC}`]: (req) => { written = JSON.parse(req.body!); return { status: 200, json: { data: { version: 5 } } }; },
  });
  const c = fakeCore();
  let dispatched: { owner: string; repo: string; event_type: string; client_payload: unknown } | undefined;
  const github = { rest: { repos: { createDispatchEvent: async (p: typeof dispatched) => { dispatched = p; } } } };
  await withEnv({ FIELD: "token", DISPATCH_REPOSITORY: "acme/app" }, () => run({ core: c.core, github }, v.http));
  assert.equal(c.failed(), "");
  assert.deepEqual(v.paths(), ["POST /v1/auth/github-jwt/login", `GET ${REC}`, `POST ${REC}`, "POST /v1/auth/token/revoke-self"]);
  const nv = written!.data.token;
  assert.equal(written!.options.cas, 4);
  assert.equal(written!.data.user, "svc");
  assert.notEqual(nv, "OLD_SECRET");
  assert.equal(Buffer.from(nv, "base64").length, 32);
  for (const s of [nv, "OLD_SECRET", "THE_JWT", "hvs.ROTATOR"]) assert.ok(c.masked.includes(s), `masked ${s}`);
  assert.deepEqual(c.out, { version: "5", "previous-version": "4" });
  assert.deepEqual(dispatched, { owner: "acme", repo: "app", event_type: "vault-secret-rotated", client_payload: { path: "kv/customers/acme-prd/ci/app-token", version: 5 } });
  const visible = [...c.logs, ...c.summary, JSON.stringify(dispatched), JSON.stringify(c.out)].join("\n");
  for (const s of [nv, "OLD_SECRET", "THE_JWT", "hvs.ROTATOR"]) assert.ok(!visible.includes(s), `must not show ${s}`);
  assert.match(c.summary.join(""), /v4 → \*\*v5\*\*/);
});

test("rotate: the first rotation (404) writes with cas 0; source input takes NEW_VALUE", async () => {
  let written: { options: { cas: number }; data: Record<string, string> } | undefined;
  const v = fakeVault({ [`POST ${REC}`]: (req) => { written = JSON.parse(req.body!); return { status: 200, json: { data: { version: 1 } } }; } });
  const c = fakeCore();
  await withEnv({ SOURCE: "input", NEW_VALUE: "minted-by-api\nline2" }, () => run({ core: c.core, github: {} }, v.http));
  assert.equal(c.failed(), "");
  assert.deepEqual(written, { options: { cas: 0 }, data: { value: "minted-by-api\nline2" } });
  for (const s of ["minted-by-api\nline2", "minted-by-api", "line2"]) assert.ok(c.masked.includes(s));
  assert.equal(c.out["previous-version"], "0");
});

test("rotate: a CAS conflict (another rotation won) fails the step; the token is still revoked", async () => {
  const v = fakeVault({
    "GET /v1/kv/data/p": () => ({ status: 200, json: { data: { data: { value: "a" }, metadata: { version: 1 } } } }),
    "POST /v1/kv/data/p": () => ({ status: 400, json: { errors: ["check-and-set parameter did not match the current version"] } }),
  });
  const c = fakeCore();
  await withEnv({ SECRET_PATH: "p" }, () => run({ core: c.core, github: {} }, v.http));
  assert.match(c.failed(), /check-and-set parameter did not match/);
  assert.equal(v.paths().at(-1), "POST /v1/auth/token/revoke-self");
  assert.equal(c.out.version, undefined);
});

test("rotate: a failed dispatch after the write fails the step, names the new version, and still revokes", async () => {
  const v = fakeVault({ [`POST ${REC}`]: () => ({ status: 200, json: { data: { version: 2 } } }) });
  const c = fakeCore();
  const github = { rest: { repos: { createDispatchEvent: async () => { throw new Error("Resource not accessible by integration"); } } } };
  await withEnv({ DISPATCH_REPOSITORY: "acme/other" }, () => run({ core: c.core, github }, v.http));
  assert.match(c.failed(), /rotated to v2, but the repository_dispatch to acme\/other failed/);
  assert.equal(c.out.version, "2");
  assert.equal(v.paths().at(-1), "POST /v1/auth/token/revoke-self");
});

test("rotate: a denied KV read (403) fails the step and still revokes the token", async () => {
  const v = fakeVault({ [`GET ${REC}`]: () => ({ status: 403, json: { errors: ["permission denied"] } }) });
  const c = fakeCore();
  await withEnv({}, () => run({ core: c.core, github: {} }, v.http));
  assert.match(c.failed(), /HTTP 403/);
  assert.deepEqual(v.paths(), ["POST /v1/auth/github-jwt/login", `GET ${REC}`, "POST /v1/auth/token/revoke-self"]);
});

test("rotate: keep-fields is case-insensitive", async () => {
  let written: { data: Record<string, string> } | undefined;
  const v = fakeVault({
    [`GET ${REC}`]: () => ({ status: 200, json: { data: { data: { value: "old", user: "svc" }, metadata: { version: 1 } } } }),
    [`POST ${REC}`]: (req) => { written = JSON.parse(req.body!); return { status: 200, json: { data: { version: 2 } } }; },
  });
  await withEnv({ KEEP_FIELDS: "False" }, () => run({ core: fakeCore().core, github: {} }, v.http));
  assert.deepEqual(Object.keys(written!.data), ["value"]);
});

test("rotate: an unchanged value is refused (nothing rotated)", async () => {
  const v = fakeVault({ [`GET ${REC}`]: () => ({ status: 200, json: { data: { data: { value: "same" }, metadata: { version: 3 } } } }) });
  const c = fakeCore();
  await withEnv({ SOURCE: "input", NEW_VALUE: "same" }, () => run({ core: c.core, github: {} }, v.http));
  assert.match(c.failed(), /equals the current one/);
  assert.ok(!v.paths().includes(`POST ${REC}`));
});

test("rotate: bad inputs fail before any Vault call", async () => {
  for (const vars of [{ SECRET_PATH: "a/../b" }, { KV_MOUNT: "" }, { FIELD: "a b" }, { SOURCE: "random" }, { SOURCE: "input" }, { LENGTH: "8" }, { ENCODING: "utf8" }, { DISPATCH_REPOSITORY: "nope" }]) {
    const v = fakeVault({});
    const c = fakeCore();
    await withEnv(vars, () => run({ core: c.core, github: {} }, v.http));
    assert.notEqual(c.failed(), "", JSON.stringify(vars));
    assert.equal(v.calls.length, 0, JSON.stringify(vars));
  }
});

test("summary: names and versions only", () => {
  const md = summaryMarkdown({ vault: "https://v", role: "r", mount: "kv", path: "a/b", field: "token", source: "generate", previous: 4, version: 5, dispatch: "acme/app", dispatched: true, revoked: true, error: "" });
  assert.match(md, /✅ rotated/);
  assert.match(md, /`kv\/a\/b` field `token`/);
  assert.match(md, /path \+ version only/);
  assert.match(md, /revoked ✅/);
});
