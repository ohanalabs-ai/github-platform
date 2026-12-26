import { test } from "node:test";
import assert from "node:assert/strict";
import run, { fetchSecrets, parseSecrets, stringValue, summaryMarkdown, type Entry, type Http, type HttpRequest } from "./fetch-secrets.ts";

const AK = "planeo/data/clouds/aws/eks/platform/artifact-keeper/automation";

test("parseSecrets: the vault-action line form, several entries per line, comments and blanks skipped", () => {
  const e = parseSecrets(`
    # the Keeper token
    ${AK} api_token | AK_TOKEN ;
    planeo/data/x a | A ; planeo/data/x b|B;
  `);
  assert.deepEqual(e.map((x) => [x.path, x.key, x.env, x.line]), [[AK, "api_token", "AK_TOKEN", 3], ["planeo/data/x", "a", "A", 4], ["planeo/data/x", "b", "B", 4]]);
});

test("parseSecrets: malformed lines are rejected with the line number", () => {
  assert.throws(() => parseSecrets(`${AK} api_token | AK_TOKEN`), /line 1: each entry ends with `;`/);
  assert.throws(() => parseSecrets(`ok/data/x k | K ;\n${AK} api_token AK_TOKEN ;`), /line 2: expected `<kv path> <key> \| <ENV_NAME>`/);
  assert.throws(() => parseSecrets(`${AK} api_token | AK_TOKEN ;;`), /line 1: an empty entry/);
  assert.throws(() => parseSecrets(`${AK} | AK_TOKEN ;`), /line 1: expected/);
  assert.throws(() => parseSecrets(""), /no entries/);
});

test("parseSecrets: env names, paths and keys are checked; duplicate env names rejected", () => {
  assert.throws(() => parseSecrets(`${AK} api_token | ak_token ;`), /env name "ak_token" must match/);
  assert.throws(() => parseSecrets(`${AK} api_token | 1AK ;`), /must match/);
  assert.throws(() => parseSecrets(`${AK} a | T ;\n${AK} b | T ;`), /line 2: env name T is already set by line 1/);
  assert.throws(() => parseSecrets(`planeo/clouds/x k | K ;`), /not a KV v2 path/);
  assert.throws(() => parseSecrets(`planeo/data/../sys/x k | K ;`), /invalid path/);
  assert.throws(() => parseSecrets(`/planeo/data/x k | K ;`), /invalid path/);
  assert.throws(() => parseSecrets(`planeo/data/x k$ | K ;`), /invalid key/);
});

test("stringValue: strings as they are, anything else as JSON", () => {
  assert.equal(stringValue("s"), "s");
  assert.equal(stringValue(5), "5");
  assert.equal(stringValue({ a: 1 }), '{"a":1}');
});

function fakeVault(over: Partial<Record<string, { status: number; json: unknown }>> = {}) {
  const calls: HttpRequest[] = [];
  const http: Http = async (req) => {
    calls.push(req);
    const path = new URL(req.url).pathname;
    if (over[path]) return over[path]!;
    if (path === "/v1/auth/jwt/login") return { status: 200, json: { auth: { client_token: "hvs.TOKEN" } } };
    if (path === `/v1/${AK}`) return { status: 200, json: { data: { data: { api_token: "ak_SECRET", other: "x" } } } };
    if (path === "/v1/planeo/data/multi") return { status: 200, json: { data: { data: { pem: "line1\nline2" } } } };
    if (path === "/v1/auth/token/revoke-self") return { status: 204, json: null };
    return { status: 404, json: { errors: [] } };
  };
  return { http, calls };
}

const opts = (http: Http, entries: Entry[], seen: { values: [string, string][]; tokens: string[] }) => ({
  url: "https://vault.example:8200/", role: "gha-customers-pr", mount: "jwt", jwt: "JWT", namespace: "", entries, http,
  onValue: (e: Entry, v: string) => seen.values.push([e.env, v]),
  onToken: (t: string) => seen.tokens.push(t),
});

test("fetchSecrets: login → read → revoke-self, in that order; the token is handed over before any read", async () => {
  const { http, calls } = fakeVault();
  const seen = { values: [] as [string, string][], tokens: [] as string[] };
  const r = await fetchSecrets(opts(http, parseSecrets(`${AK} api_token | AK_TOKEN ;\n${AK} other | OTHER ;`), seen));
  assert.deepEqual(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`), ["POST /v1/auth/jwt/login", `GET /v1/${AK}`, "POST /v1/auth/token/revoke-self"], "one read per path");
  assert.deepEqual(JSON.parse(calls[0].body!), { role: "gha-customers-pr", jwt: "JWT" });
  assert.equal(calls[1].headers["X-Vault-Token"], "hvs.TOKEN");
  assert.deepEqual(seen.tokens, ["hvs.TOKEN"]);
  assert.deepEqual(seen.values, [["AK_TOKEN", "ak_SECRET"], ["OTHER", "x"]]);
  assert.equal(r.revoked, true);
  assert.equal(r.error, "");
});

test("fetchSecrets: the namespace header and a custom auth mount", async () => {
  const { http, calls } = fakeVault({ "/v1/auth/github-jwt/login": { status: 200, json: { auth: { client_token: "t" } } } });
  await fetchSecrets({ ...opts(http, parseSecrets(`${AK} api_token | AK ;`), { values: [], tokens: [] }), mount: "/github-jwt/", namespace: "team" });
  assert.equal(new URL(calls[0].url).pathname, "/v1/auth/github-jwt/login");
  assert.ok(calls.every((c) => c.headers["X-Vault-Namespace"] === "team"));
});

test("fetchSecrets: a failed login throws with Vault's message and nothing is read or revoked", async () => {
  const { http, calls } = fakeVault({ "/v1/auth/jwt/login": { status: 400, json: { errors: ['role "x" could not be found'] } } });
  await assert.rejects(fetchSecrets(opts(http, parseSecrets(`${AK} api_token | AK ;`), { values: [], tokens: [] })), /login to auth\/jwt with role gha-customers-pr failed \(HTTP 400\): role "x" could not be found/);
  assert.equal(calls.length, 1);
});

test("fetchSecrets: a denied read is an error naming path only, and the token is still revoked", async () => {
  const { http, calls } = fakeVault({ [`/v1/${AK}`]: { status: 403, json: { errors: ["permission denied"] } } });
  const seen = { values: [] as [string, string][], tokens: [] as string[] };
  const r = await fetchSecrets(opts(http, parseSecrets(`${AK} api_token | AK ;`), seen));
  assert.match(r.error, new RegExp(`read ${AK} failed \\(HTTP 403\\): the role's policy does not grant it`));
  assert.equal(r.revoked, true);
  assert.equal(calls.at(-1)!.url.endsWith("/v1/auth/token/revoke-self"), true);
  assert.deepEqual(seen.values, []);
});

test("fetchSecrets: a missing key is an error naming path and key, never a value", async () => {
  const { http } = fakeVault();
  const r = await fetchSecrets(opts(http, parseSecrets(`${AK} nope | AK ;`), { values: [], tokens: [] }));
  assert.equal(r.error, `read ${AK}: key nope is not there`);
  assert.doesNotMatch(r.error, /ak_SECRET/);
});

test("fetchSecrets: a revoke failure is reported, not thrown", async () => {
  const { http } = fakeVault({ "/v1/auth/token/revoke-self": { status: 500, json: null } });
  const r = await fetchSecrets(opts(http, parseSecrets(`${AK} api_token | AK ;`), { values: [], tokens: [] }));
  assert.equal(r.revoked, false);
  assert.equal(r.revokeError, "HTTP 500");
});

test("fetchSecrets: url, role and mount are checked before any request", async () => {
  const { http, calls } = fakeVault();
  const e = parseSecrets(`${AK} api_token | AK ;`);
  const s = { values: [], tokens: [] };
  await assert.rejects(fetchSecrets({ ...opts(http, e, s), url: "vault.example" }), /http\(s\) URL/);
  await assert.rejects(fetchSecrets({ ...opts(http, e, s), role: "" }), /role is required/);
  await assert.rejects(fetchSecrets({ ...opts(http, e, s), mount: "../sys" }), /invalid auth mount/);
  assert.equal(calls.length, 0);
});

test("summary: names only", () => {
  const e = parseSecrets(`${AK} api_token | AK_TOKEN ;`);
  const md = summaryMarkdown({ url: "https://v", role: "r", mount: "jwt", entries: e, read: e, revoked: true, error: "", exported: true, outputs: false });
  assert.match(md, /✅ 1 value\(s\)/);
  assert.match(md, /token revoked ✅/);
  assert.match(md, new RegExp(`\\| \`${AK}\` \\| \`api_token\` \\| env \`AK_TOKEN\` \\| ✅ \\|`));
});

test("run: masks the JWT, the token and every value (and each line of a multi-line one) before exporting", async () => {
  const masked: string[] = [];
  const order: string[] = [];
  const exported: Record<string, string> = {};
  const summary: string[] = [];
  let failed = "";
  const core = {
    getIDToken: async (aud?: string) => { order.push(`jwt:${aud}`); return "THE_JWT"; },
    setSecret: (v: string) => { masked.push(v); order.push(`mask:${v}`); },
    exportVariable: (k: string, v: string) => { exported[k] = v; order.push(`export:${k}`); },
    setOutput: () => {}, warning: () => {}, info: () => {},
    setFailed: (m: string) => { failed = m; },
    summary: { addRaw: (t: string) => { summary.push(t); return { write: async () => undefined }; } },
  };
  const { http } = fakeVault();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    const r = await http({ method: init.method as "GET", url, headers: init.headers, body: init.body });
    return { status: r.status, text: async () => (r.json === null ? "" : JSON.stringify(r.json)) };
  }) as unknown as typeof fetch;
  const env = { VAULT_URL: "https://vault.example", VAULT_ROLE: "r", AUDIENCE: "https://github.com/planeodev", SECRETS: `${AK} api_token | AK_TOKEN ;\nplaneo/data/multi pem | PEM ;`, SET_OUTPUTS: "false" };
  Object.assign(process.env, env);
  try {
    await run({ core });
  } finally {
    globalThis.fetch = realFetch;
    for (const k of Object.keys(env)) delete process.env[k];
  }
  assert.equal(failed, "");
  assert.deepEqual(exported, { AK_TOKEN: "ak_SECRET", PEM: "line1\nline2" });
  for (const v of ["THE_JWT", "hvs.TOKEN", "ak_SECRET", "line1\nline2", "line1", "line2"]) assert.ok(masked.includes(v), `masked ${v}`);
  assert.ok(order.indexOf("mask:ak_SECRET") < order.indexOf("export:AK_TOKEN"));
  assert.equal(order[0], "jwt:https://github.com/planeodev");
  const text = summary.join("");
  for (const v of ["THE_JWT", "hvs.TOKEN", "ak_SECRET", "line1"]) assert.doesNotMatch(text, new RegExp(v), `summary must not hold ${v}`);
});
