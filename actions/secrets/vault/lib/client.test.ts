// node --test actions/secrets/vault/lib/client.test.ts — a fake Vault (injected Http), no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { caHttp, decodeCa, isLoopbackUrl, loginFromEnv, normalizeUrl, safePath, Vault, VaultError, type Http, type HttpRequest } from "./client.ts";

type Route = (req: HttpRequest) => { status: number; json: unknown };
function fakeVault(routes: Record<string, Route>) {
  const calls: HttpRequest[] = [];
  const http: Http = async (req) => {
    calls.push(req);
    const h = routes[`${req.method} ${new URL(req.url).pathname}`];
    return h ? h(req) : { status: 404, json: { errors: [] } };
  };
  return { http, calls, paths: () => calls.map((c) => `${c.method} ${new URL(c.url).pathname}`) };
}

const LOGIN = { status: 200, json: { auth: { client_token: "hvs.CLIENT", lease_duration: 900, policies: ["default", "ci-image-signer-acme"], accessor: "acc" } } };
const REVOKE = { status: 204, json: null };

test("normalizeUrl: https only (http with allowHttp), trailing slash dropped, no query/fragment/credentials", () => {
  assert.equal(normalizeUrl("https://vault.example.com/"), "https://vault.example.com");
  assert.equal(normalizeUrl(" https://vault.example.com:8200/proxy// "), "https://vault.example.com:8200/proxy");
  assert.throws(() => normalizeUrl("http://vault.example.com"), /https/);
  assert.equal(normalizeUrl("http://127.0.0.1:8200", true), "http://127.0.0.1:8200");
  assert.throws(() => normalizeUrl("https://v.example.com/?x=1"), /query/);
  assert.throws(() => normalizeUrl("https://u:p@v.example.com"), /credentials/);
  assert.throws(() => normalizeUrl("vault.example.com"), /absolute/);
});

test("safePath: refuses traversal, empty segments and odd characters; trims outer slashes", () => {
  assert.equal(safePath("/customers/acme-prd/ci/token/", "p"), "customers/acme-prd/ci/token");
  assert.throws(() => safePath("customers/../platform", "p"), /'\.\.'/);
  assert.throws(() => safePath("..", "p"), /'\.\.'/);
  assert.throws(() => safePath("a/./b", "p"), /'\.'/);
  assert.throws(() => safePath("a//b", "p"), /empty/);
  assert.throws(() => safePath("a b", "p"), /characters/);
  assert.throws(() => safePath("a?b", "p"), /characters/);
  assert.throws(() => safePath("", "p"), /empty/);
});

test("decodeCa / caHttp: a raw PEM or a base64 PEM; garbage refused", () => {
  const pem = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
  assert.equal(decodeCa(pem), pem.trim());
  assert.equal(decodeCa(Buffer.from(pem).toString("base64")), pem);
  assert.throws(() => decodeCa(Buffer.from("hello").toString("base64")), /PEM/);
  assert.throws(() => decodeCa(""), /empty/);
  assert.throws(() => caHttp(Buffer.from("hello").toString("base64")), /PEM/);
  assert.equal(typeof caHttp(pem), "function");
});

test("login: role + jwt posted unauthenticated; the token goes to onToken before login returns; later calls carry it", async () => {
  const order: string[] = [];
  const { http, calls } = fakeVault({
    "POST /v1/auth/github-jwt/login": () => { order.push("login-http"); return LOGIN; },
    "GET /v1/transit/keys/k": () => ({ status: 200, json: { data: { type: "ecdsa-p256", latest_version: 1, keys: { "1": { public_key: "PEM1" } } } } }),
  });
  const v = new Vault("https://vault.example.com", { http, namespace: "team", onToken: (t) => order.push(`token:${t}`) });
  const r = await v.login("github-jwt", "acme-ci", "THE_JWT");
  order.push("returned");
  assert.deepEqual(order, ["login-http", "token:hvs.CLIENT", "returned"]);
  assert.deepEqual(r, { ttl: 900, policies: ["default", "ci-image-signer-acme"], accessor: "acc" });
  assert.deepEqual(JSON.parse(calls[0].body!), { role: "acme-ci", jwt: "THE_JWT" });
  assert.equal(calls[0].headers["X-Vault-Token"], undefined);
  await v.transitKey("transit", "k");
  assert.equal(calls[1].headers["X-Vault-Token"], "hvs.CLIENT");
  assert.ok(calls.every((c) => c.headers["X-Vault-Namespace"] === "team"));
});

test("login 403: VaultError with Vault's message, never the JWT; no token kept", async () => {
  const { http } = fakeVault({ "POST /v1/auth/github-jwt/login": () => ({ status: 403, json: { errors: ["permission denied"] } }) });
  const tokens: string[] = [];
  const v = new Vault("https://vault.example.com", { http, onToken: (t) => tokens.push(t) });
  await assert.rejects(v.login("github-jwt", "r", "SECRET-JWT"), (e: Error) =>
    e instanceof VaultError && e.status === 403 && /login to auth\/github-jwt with role r failed \(HTTP 403\): permission denied/.test(e.message) && !e.message.includes("SECRET-JWT"));
  assert.equal(v.token, "");
  assert.deepEqual(tokens, []);
  await assert.rejects(v.request("GET", "x"), /not logged in/);
});

test("revokeSelf: forgets the token even when Vault refuses; a no-op when not logged in", async () => {
  const { http, paths } = fakeVault({ "POST /v1/auth/github-jwt/login": () => LOGIN, "POST /v1/auth/token/revoke-self": () => ({ status: 500, json: null }) });
  const v = new Vault("https://vault.example.com", { http });
  await v.revokeSelf();
  assert.deepEqual(paths(), []);
  await v.login("github-jwt", "r", "j");
  await assert.rejects(v.revokeSelf(), (e: Error) => e instanceof VaultError && e.message === "HTTP 500");
  assert.equal(v.token, "");
});

test("a thrown Transit sign still lets the caller revoke (try/finally) — the token is revoked", async () => {
  const { http, paths } = fakeVault({
    "POST /v1/auth/github-jwt/login": () => LOGIN,
    "POST /v1/transit/sign/k/sha2-256": () => ({ status: 403, json: { errors: ["permission denied"] } }),
    "POST /v1/auth/token/revoke-self": () => REVOKE,
  });
  const v = new Vault("https://vault.example.com", { http });
  await v.login("github-jwt", "r", "j");
  await assert.rejects(async () => {
    try { await v.transitSign("transit", "k", "aGk="); } finally { await v.revokeSelf(); }
  }, /POST \/v1\/transit\/sign\/k\/sha2-256 failed \(HTTP 403\): permission denied — the role's policies/);
  assert.equal(paths().at(-1), "POST /v1/auth/token/revoke-self");
});

test("transitSign: body + hash path + options; parses the key version; refuses an odd signature", async () => {
  let body: unknown;
  const { http } = fakeVault({
    "POST /v1/auth/github-jwt/login": () => LOGIN,
    "POST /v1/transit/sign/k/sha2-256": (r) => { body = JSON.parse(r.body!); return { status: 200, json: { data: { signature: "vault:v3:MEUCIQ==" } } }; },
    "POST /v1/transit/sign/k/sha2-512": () => ({ status: 200, json: { data: { signature: "nope" } } }),
  });
  const v = new Vault("https://vault.example.com", { http });
  await v.login("github-jwt", "r", "j");
  assert.deepEqual(await v.transitSign("transit", "k", "aGk="), { signature: "vault:v3:MEUCIQ==", keyVersion: 3 });
  assert.deepEqual(body, { input: "aGk=" });
  await v.transitSign("transit", "k", "aGk=", { prehashed: true, marshalingAlgorithm: "asn1" });
  assert.deepEqual(body, { input: "aGk=", prehashed: true, marshaling_algorithm: "asn1" });
  await assert.rejects(v.transitSign("transit", "k", "aGk=", { hashAlgorithm: "sha2-512" }), /unexpected signature format/);
  await assert.rejects(v.transitSign("transit/../sys", "k", "aGk="), /'\.\.'/);
});

test("transitKey: flags, latest version and per-version public keys", async () => {
  const { http } = fakeVault({
    "POST /v1/auth/github-jwt/login": () => LOGIN,
    "GET /v1/transit/keys/k": () => ({ status: 200, json: { data: { type: "ecdsa-p256", exportable: true, allow_plaintext_backup: false, latest_version: 2, keys: { "1": { public_key: "PEM1" }, "2": { public_key: "PEM2" } } } } }),
  });
  const v = new Vault("https://vault.example.com", { http });
  await v.login("github-jwt", "r", "j");
  const k = await v.transitKey("transit", "k");
  assert.equal(k.type, "ecdsa-p256");
  assert.equal(k.exportable, true);
  assert.equal(k.allowPlaintextBackup, false);
  assert.equal(k.latestVersion, 2);
  assert.equal(k.publicKeyPem(1), "PEM1");
  assert.equal(k.publicKeyPem(2), "PEM2");
  assert.equal(k.publicKeyPem(3), "");
});

test("M4 — transitKey fails closed: a response without the exportable / plaintext-backup flags counts as exportable", async () => {
  const { http } = fakeVault({
    "POST /v1/auth/github-jwt/login": () => LOGIN,
    "GET /v1/transit/keys/k": () => ({ status: 200, json: { data: { type: "ecdsa-p256", latest_version: 1, keys: { "1": { public_key: "PEM1" } } } } }),
    "GET /v1/transit/keys/s": () => ({ status: 200, json: { data: { type: "ecdsa-p256", exportable: "false", allow_plaintext_backup: false, latest_version: 1, keys: {} } } }),
    "GET /v1/transit/keys/ok": () => ({ status: 200, json: { data: { type: "ecdsa-p256", exportable: false, allow_plaintext_backup: false, latest_version: 1, keys: {} } } }),
  });
  const v = new Vault("https://vault.example.com", { http });
  await v.login("github-jwt", "r", "j");
  const k = await v.transitKey("transit", "k");
  assert.equal(k.exportable, true);
  assert.equal(k.allowPlaintextBackup, true);
  assert.equal((await v.transitKey("transit", "s")).exportable, true, "a string is not false");
  const ok = await v.transitKey("transit", "ok");
  assert.equal(ok.exportable, false);
  assert.equal(ok.allowPlaintextBackup, false);
});

test("kvRead: null on 404, data + version on 200, VaultError otherwise; kvWriteCas sends options.cas", async () => {
  let written: unknown;
  const { http } = fakeVault({
    "POST /v1/auth/github-jwt/login": () => LOGIN,
    "GET /v1/kv/data/a/b": () => ({ status: 200, json: { data: { data: { value: "x" }, metadata: { version: 4 } } } }),
    "GET /v1/kv/data/denied": () => ({ status: 403, json: { errors: ["permission denied"] } }),
    "POST /v1/kv/data/a/b": (r) => { written = JSON.parse(r.body!); return { status: 200, json: { data: { version: 5 } } }; },
  });
  const v = new Vault("https://vault.example.com", { http });
  await v.login("github-jwt", "r", "j");
  assert.equal(await v.kvRead("kv", "missing"), null);
  assert.deepEqual(await v.kvRead("kv", "a/b"), { data: { value: "x" }, version: 4 });
  await assert.rejects(v.kvRead("kv", "denied"), (e: Error) => e instanceof VaultError && e.status === 403);
  assert.equal(await v.kvWriteCas("kv", "a/b", { value: "y" }, 4), 5);
  assert.deepEqual(written, { options: { cas: 4 }, data: { value: "y" } });
  await assert.rejects(v.kvWriteCas("kv", "a/b", {}, -1), /cas/);
});

test("loginFromEnv: the JWT and the client token are masked before any log line; audience passed through", async () => {
  const order: string[] = [];
  const core = {
    getIDToken: async (aud?: string) => { order.push(`jwt:${aud ?? "(default)"}`); return "THE_JWT"; },
    setSecret: (s: string) => order.push(`mask:${s}`),
    info: (m: string) => order.push(`info:${m}`),
  };
  const { http, calls } = fakeVault({ "POST /v1/auth/gh/acme/login": () => LOGIN });
  const v = await loginFromEnv(core, { VAULT_URL: "https://vault.example.com", VAULT_AUTH_PATH: "gh/acme", VAULT_ROLE: "acme-ci", VAULT_AUDIENCE: "https://vault.example.com/acme" }, http);
  assert.equal(v.token, "hvs.CLIENT");
  assert.deepEqual(order.slice(0, 3), ["jwt:https://vault.example.com/acme", "mask:THE_JWT", "mask:hvs.CLIENT"]);
  const firstInfo = order.findIndex((o) => o.startsWith("info:"));
  assert.ok(firstInfo > order.indexOf("mask:hvs.CLIENT"));
  for (const o of order.filter((x) => x.startsWith("info:"))) assert.ok(!o.includes("THE_JWT") && !o.includes("hvs.CLIENT"));
  assert.equal(JSON.parse(calls[0].body!).jwt, "THE_JWT");
});

test("loginFromEnv: empty audience → GitHub's default (no argument); https enforced; role required before any request", async () => {
  const auds: (string | undefined)[] = [];
  const core = { getIDToken: async (aud?: string) => { auds.push(aud); return "J"; }, setSecret: () => {}, info: () => {} };
  const { http, calls } = fakeVault({ "POST /v1/auth/github-jwt/login": () => LOGIN });
  await loginFromEnv(core, { VAULT_URL: "https://vault.example.com", VAULT_ROLE: "r" }, http);
  assert.deepEqual(auds, [undefined]);
  await assert.rejects(loginFromEnv(core, { VAULT_URL: "http://vault.example.com", VAULT_ROLE: "r" }, http), /https/);
  await assert.rejects(loginFromEnv(core, { VAULT_URL: "https://vault.example.com", VAULT_ROLE: "" }, http), /vault-role is required/);
  assert.equal(calls.length, 1);
  await loginFromEnv(core, { VAULT_URL: "http://127.0.0.1:8200", VAULT_ROLE: "r", VAULT_ALLOW_HTTP: "true" }, fakeVault({ "POST /v1/auth/github-jwt/login": () => LOGIN }).http);
});

test("M1 — VAULT_ALLOW_HTTP reaches loopback hosts only; a remote http Vault is refused before any request", async () => {
  const fakeCore = () => ({ core: { getIDToken: async () => "J", setSecret: () => {}, info: () => {} } });
  for (const u of ["http://127.0.0.1:8200", "http://localhost:8200", "http://[::1]:8200"])
    await loginFromEnv(fakeCore().core, { VAULT_URL: u, VAULT_ROLE: "r", VAULT_ALLOW_HTTP: "true" }, fakeVault({ "POST /v1/auth/github-jwt/login": () => LOGIN }).http);
  for (const u of ["http://vault.example.com", "http://100.64.0.7:8200", "http://127.0.0.1.example.com", "http://vault.tailnet.ts.net"]) {
    const f = fakeVault({ "POST /v1/auth/github-jwt/login": () => LOGIN });
    await assert.rejects(loginFromEnv(fakeCore().core, { VAULT_URL: u, VAULT_ROLE: "r", VAULT_ALLOW_HTTP: "true" }, f.http), /https/, u);
    assert.equal(f.calls.length, 0, u);
  }
  assert.equal(isLoopbackUrl("not a url"), false);
});
