// 🔐 vault fetch-secrets — native TypeScript, no third-party action: GitHub OIDC token → Vault JWT login
// (`role`, auth mount `path`, `audience`, optional CA PEM, optional namespace) → KV v2 reads → each value masked
// (core.setSecret) BEFORE anything else touches it → exported as the caller's mapping says → the Vault token revoked
// (auth/token/revoke-self) in `finally`, in the same step. Never logs a value, the Vault token or the JWT; errors name
// the path and key only. OpenBao is API-compatible: switching stores means changing this one action.
//
// Mapping, one or more entries per line, each ended by `;` (the familiar vault-action form):
//   <kv-v2 path> <key> | <ENV_NAME> ;
//   planeo/data/clouds/aws/eks/platform/artifact-keeper/automation api_token | AK_TOKEN ;
import { Vault, VaultError, caHttp, fetchHttp, type Http } from "./client.ts";

export interface Entry { path: string; key: string; env: string; line: number }

const PATH_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._@-]+)+$/;
const KEY_RE = /^[A-Za-z0-9._-]+$/;
const ENV_RE = /^[A-Z_][A-Z0-9_]*$/;
const MOUNT_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

/** The `secrets` input → entries. Rejects malformed lines (with the line number), bad names and duplicate env names. */
export function parseSecrets(text: string): Entry[] {
  const out: Entry[] = [];
  const seen = new Map<string, number>();
  text.split(/\r?\n/).forEach((raw, i) => {
    const n = i + 1;
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    if (!line.endsWith(";")) throw new Error(`secrets line ${n}: each entry ends with \`;\` (\`<kv path> <key> | <ENV_NAME> ;\`)`);
    for (const part of line.slice(0, -1).split(";")) {
      const e = part.trim();
      if (!e) throw new Error(`secrets line ${n}: an empty entry (\`;;\`)`);
      const m = /^(\S+)\s+(\S+)\s*\|\s*(\S+)$/.exec(e);
      if (!m) throw new Error(`secrets line ${n}: expected \`<kv path> <key> | <ENV_NAME>\``);
      const [, path, key, env] = m;
      if (!PATH_RE.test(path) || path.split("/").some((s) => s === "." || s === "..")) throw new Error(`secrets line ${n}: invalid path ${JSON.stringify(path)}`);
      if (!path.split("/").slice(1, -1).includes("data")) throw new Error(`secrets line ${n}: ${path} is not a KV v2 path (<mount>/data/<path>)`);
      if (!KEY_RE.test(key)) throw new Error(`secrets line ${n}: invalid key ${JSON.stringify(key)}`);
      if (!ENV_RE.test(env)) throw new Error(`secrets line ${n}: env name ${JSON.stringify(env)} must match ^[A-Z_][A-Z0-9_]*$`);
      if (seen.has(env)) throw new Error(`secrets line ${n}: env name ${env} is already set by line ${seen.get(env)}`);
      seen.set(env, n);
      out.push({ path, key, env, line: n });
    }
  });
  if (!out.length) throw new Error("secrets: no entries");
  return out;
}

// The HTTP shape, the transports and the login/revoke live in the shared client (client.ts); re-exported so
// callers and tests that import them from here keep working.
export { caHttp, fetchHttp, type Http, type HttpRequest, type HttpResponse } from "./client.ts";

export function stringValue(v: unknown): string {
  return typeof v === "string" ? v : JSON.stringify(v);
}

export interface FetchOptions {
  url: string;
  role: string;
  mount: string;
  jwt: string;
  namespace?: string;
  entries: Entry[];
  http: Http;
  /** called with each value the moment it is read (mask it here) */
  onValue: (e: Entry, value: string) => void;
  /** called with the Vault token the moment the login returns (mask it here) */
  onToken: (token: string) => void;
}

export interface FetchResult { read: Entry[]; revoked: boolean; revokeError: string; /** a read failure (the login succeeded; the token was still revoked) */ error: string }

/** login → reads → revoke-self (always, once logged in). Throws when the login fails; a read failure is `error`. */
export async function fetchSecrets(o: FetchOptions): Promise<FetchResult> {
  if (!/^https?:\/\//.test(o.url)) throw new Error("url must be an http(s) URL");
  if (!o.role) throw new Error("role is required");
  const mount = (o.mount || "jwt").replace(/^\/+|\/+$/g, "");
  if (!MOUNT_RE.test(mount) || mount.split("/").some((x) => x === "." || x === "..")) throw new Error(`invalid auth mount ${JSON.stringify(o.mount)}`);
  // allowHttp: this action has always accepted http:// (the check above); the client enforces https elsewhere.
  const vault = new Vault(o.url, { http: o.http, namespace: o.namespace, allowHttp: true, onToken: o.onToken });
  await vault.login(mount, o.role, o.jwt); // throws "Vault login to auth/<mount> with role <role> failed (HTTP n): …"

  const read: Entry[] = [];
  const result: FetchResult = { read, revoked: false, revokeError: "", error: "" };
  try {
    const cache = new Map<string, Record<string, unknown>>();
    for (const e of o.entries) {
      let data = cache.get(e.path);
      if (!data) {
        const r = await vault.request("GET", e.path);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const d = (r.json as any)?.data?.data;
        if (r.status !== 200 || !d || typeof d !== "object") throw new Error(`read ${e.path} failed (HTTP ${r.status})${r.status === 403 ? ": the role's policy does not grant it" : r.status === 404 ? ": no such secret" : ""}`);
        data = d as Record<string, unknown>;
        cache.set(e.path, data);
      }
      if (!(e.key in data) || data[e.key] === null || data[e.key] === undefined) throw new Error(`read ${e.path}: key ${e.key} is not there`);
      o.onValue(e, stringValue(data[e.key]));
      read.push(e);
    }
  } catch (err) {
    result.error = (err as Error).message;
  } finally {
    try {
      await vault.revokeSelf();
      result.revoked = true;
    } catch (err) {
      result.revokeError = err instanceof VaultError && err.status ? `HTTP ${err.status}` : (err as Error).message;
    }
  }
  return result;
}

export function summaryMarkdown(f: { url: string; role: string; mount: string; entries: Entry[]; read: Entry[]; revoked: boolean | null; error: string; exported: boolean; outputs: boolean }): string {
  const lines = [`## 🔐 secrets fetched — ${f.error ? "❌ failed" : `✅ ${f.read.length} value(s)`}`, ""];
  if (f.error) lines.push(f.error.replace(/\|/g, "\\|"), "");
  lines.push(`Vault \`${f.url}\` · auth \`${f.mount}\` · role \`${f.role}\` · token ${f.revoked === null ? "not issued" : f.revoked ? "revoked ✅" : "⚠️ NOT revoked"}`, "");
  lines.push("| path | key | → | read |", "|---|---|---|---|");
  for (const e of f.entries)
    lines.push(`| \`${e.path}\` | \`${e.key}\` | ${[f.exported && `env \`${e.env}\``, f.outputs && "output"].filter(Boolean).join(" · ") || "—"} | ${f.read.includes(e) ? "✅" : "—"} |`);
  lines.push("", "_Names only: no value, token or JWT is ever printed._", "");
  return lines.join("\n");
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Ctx = { core: any };

/** The action's step. */
export default async function run({ core }: Ctx): Promise<void> {
  const env = process.env;
  const url = env.VAULT_URL || "";
  const role = env.VAULT_ROLE || "";
  const mount = env.VAULT_AUTH_PATH || "jwt";
  const exportEnv = env.EXPORT_ENV !== "false";
  const outputs = env.SET_OUTPUTS !== "false";
  let entries: Entry[] = [];
  let read: Entry[] = [];
  let revoked: boolean | null = null;
  let error = "";
  try {
    entries = parseSecrets(env.SECRETS || "");
    const jwt: string = env.AUDIENCE ? await core.getIDToken(env.AUDIENCE) : await core.getIDToken();
    core.setSecret(jwt);
    const ca = env.CA_CERTIFICATE || "";
    const values = new Map<string, string>();
    const r = await fetchSecrets({
      url, role, mount, jwt, namespace: env.VAULT_NAMESPACE || "", entries,
      http: ca ? caHttp(ca) : fetchHttp,
      onToken: (t) => core.setSecret(t),
      onValue: (e, v) => {
        core.setSecret(v);
        for (const l of v.split(/\r?\n/)) if (l.trim()) core.setSecret(l); // the runner masks line by line
        values.set(e.env, v);
      },
    });
    read = r.read;
    revoked = r.revoked;
    if (!r.revoked) core.warning(`the Vault token was not revoked (${r.revokeError}); it expires with its TTL`);
    if (r.error) throw new Error(r.error);
    for (const [name, v] of values) {
      if (exportEnv) core.exportVariable(name, v);
      if (outputs) core.setOutput(name, v);
    }
    core.setOutput("env-names", JSON.stringify([...values.keys()]));
  } catch (e) {
    error = (e as Error).message;
  }
  await core.summary.addRaw(summaryMarkdown({ url, role, mount, entries, read, revoked, error, exported: exportEnv, outputs }), true).write();
  if (error) core.setFailed(error);
}
