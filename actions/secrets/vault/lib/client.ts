// 🔐 The shared Vault (or OpenBao) HTTP client of the vault actions — Node 24 built-ins only, run by
// actions/github-script. Ported from PR 43's actions/vault/client.ts + ca.ts onto main's HTTP shape
// (fetch-secrets.ts). Used by fetch-secrets, rotate-secret and actions/build/signer/vault-transit.
//
//   JWT login with the job's GitHub OIDC token   POST /v1/auth/<mount>/login
//   token self-revocation                        POST /v1/auth/token/revoke-self
//   KV v2 read / check-and-set write             GET|POST /v1/<kv>/data/<path>
//   Transit key metadata + public keys           GET  /v1/<transit>/keys/<key>
//   Transit sign                                 POST /v1/<transit>/sign/<key>/<hash>
//
// Rules: the token is handed to `onToken` (mask it there) the moment the login returns, before any
// other call or log line; errors carry Vault's own error strings and the path, never a request body
// (the JWT, a value); the HTTP function is injectable so tests need no network and no Vault.
import { request as httpsRequest } from "node:https";

export interface HttpRequest { method: "GET" | "POST"; url: string; headers: Record<string, string>; body?: string }
export interface HttpResponse { status: number; json: unknown }
export type Http = (req: HttpRequest) => Promise<HttpResponse>;

const parseJson = (t: string): unknown => { try { return t ? JSON.parse(t) : null; } catch { return null; } };

/** global fetch (public CAs). Looked up at call time, so a test can replace globalThis.fetch. */
export const fetchHttp: Http = async (req) => {
  const r = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body });
  return { status: r.status, json: parseJson(await r.text()) };
};

/** A CA input → PEM. Accepts a PEM bundle as is, or a base64-encoded PEM (the vault-action `caCertificate` shape). */
export function decodeCa(input: string): string {
  const v = (input || "").trim();
  if (!v) throw new Error("ca-certificate is empty");
  const pem = v.includes("-----BEGIN") ? v : Buffer.from(v.replace(/\s+/g, ""), "base64").toString("utf8");
  if (!/-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----/.test(pem)) throw new Error("ca-certificate is not a PEM certificate bundle (raw or base64)");
  return pem;
}

/** node:https with a CA bundle (global fetch takes no per-request CA without an npm dependency). `ca`: PEM or base64 PEM. */
export function caHttp(ca: string): Http {
  // A raw PEM is passed through byte for byte (fetch-secrets' contract); only base64 is decoded.
  const bundle = ca.includes("-----BEGIN") ? ca : decodeCa(ca);
  return (req) => new Promise((resolve, reject) => {
    const u = new URL(req.url);
    if (u.protocol !== "https:") return reject(new Error("ca-certificate needs an https url"));
    const r = httpsRequest(u, { method: req.method, headers: req.headers, ca: bundle, timeout: 30000 }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { data += c; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, json: parseJson(data) }));
    });
    r.on("timeout", () => r.destroy(new Error("timed out")));
    r.on("error", (e) => reject(new Error(`request to ${u.host}${u.pathname} failed: ${e.message}`)));
    if (req.body) r.write(req.body);
    r.end();
  });
}

/** A path that cannot escape its mount: no empty / `.` / `..` segments, only [A-Za-z0-9._-/@]. Trims outer slashes. */
export function safePath(p: string, what: string): string {
  const v = (p || "").trim().replace(/^\/+|\/+$/g, "");
  if (!v) throw new Error(`${what} is empty`);
  if (!/^[A-Za-z0-9._\-/@]+$/.test(v)) throw new Error(`${what} has characters outside [A-Za-z0-9._-/@]: ${JSON.stringify(v)}`);
  for (const seg of v.split("/")) {
    if (!seg || seg === "." || seg === "..") throw new Error(`${what} has an empty, '.' or '..' segment: ${JSON.stringify(v)}`);
  }
  return v;
}

/** `https://vault.example.com/` → `https://vault.example.com`. https only unless allowHttp (a dev-mode self-test Vault). */
export function normalizeUrl(u: string, allowHttp = false): string {
  const raw = (u || "").trim();
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("vault url must be an absolute http(s) URL"); }
  if (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:")) {
    throw new Error(`vault url must be https:// (got ${url.protocol}//${url.host})`);
  }
  if (url.search || url.hash || url.username || url.password) throw new Error("vault url must not carry a query, fragment or credentials");
  return raw.replace(/\/+$/, "");
}

export class VaultError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/** Vault's error messages (never values) for a failed call: `: msg1; msg2`, or "". */
export function vaultErrors(json: unknown): string {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const e = (json as any)?.errors;
  return Array.isArray(e) && e.length ? `: ${e.map(String).join("; ").slice(0, 300)}` : "";
}

function hint(status: number, detail: string): string {
  return status === 400 && /claim|audience|bound/i.test(detail) ? " — the token's claims do not match the role (repository/ref/event/audience)"
    : status === 403 ? " — the role's policies do not grant this path (or the token expired)"
    : status === 404 ? " — no such mount/path"
    : status === 429 ? " — rate-limited by a Vault quota or the edge"
    : "";
}

export interface LoginResult { ttl: number; policies: string[]; accessor: string }
export interface TransitKey {
  type: string;
  exportable: boolean;
  allowPlaintextBackup: boolean;
  latestVersion: number;
  /** The PEM public key of a version ("" when the key has none, e.g. a symmetric key). */
  publicKeyPem(version: number): string;
}
export interface TransitSignOptions {
  hashAlgorithm?: "sha2-256" | "sha2-384" | "sha2-512";
  /** true → `inputB64` is already the digest */
  prehashed?: boolean;
  marshalingAlgorithm?: "asn1" | "jws";
}

export interface VaultOptions {
  http?: Http;
  namespace?: string;
  allowHttp?: boolean;
  /** called with the client token the moment the login returns (mask it here) */
  onToken?: (token: string) => void;
}

export class Vault {
  readonly url: string;
  readonly namespace: string;
  private http: Http;
  private onToken: (token: string) => void;
  /** The client token after login; "" before and after revokeSelf. Hand it to a child process via its env only. */
  token = "";

  constructor(url: string, o: VaultOptions = {}) {
    this.url = normalizeUrl(url, o.allowHttp === true);
    this.http = o.http ?? fetchHttp;
    this.namespace = o.namespace || "";
    this.onToken = o.onToken ?? (() => {});
  }

  private ns(): Record<string, string> {
    return this.namespace ? { "X-Vault-Namespace": this.namespace } : {};
  }

  /** One authenticated call; returns status + JSON and never throws on an HTTP status (callers decide). */
  async request(method: "GET" | "POST", path: string, body?: unknown): Promise<HttpResponse> {
    if (!this.token) throw new Error("not logged in to Vault");
    const headers: Record<string, string> = { "X-Vault-Token": this.token, ...this.ns() };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    return this.http({ method, url: `${this.url}/v1/${path}`, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  }

  /** request() that throws a VaultError (Vault's messages + a hint, never the body) on a non-2xx. */
  private async call(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
    const r = await this.request(method, path, body);
    if (r.status < 200 || r.status >= 300) {
      const detail = vaultErrors(r.json);
      throw new VaultError(`${method} /v1/${path} failed (HTTP ${r.status})${detail}${hint(r.status, detail)}`, r.status);
    }
    return r.json;
  }

  /** JWT login on auth/<mount> with role; stores the client token and hands it to onToken before returning. */
  async login(mount: string, role: string, jwt: string): Promise<LoginResult> {
    const m = safePath(mount, "vault auth path");
    if (!role) throw new Error("role is required");
    const r = await this.http({ method: "POST", url: `${this.url}/v1/auth/${m}/login`, headers: { "Content-Type": "application/json", ...this.ns() }, body: JSON.stringify({ role, jwt }) });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const a = (r.json as any)?.auth;
    const token = a?.client_token;
    if (r.status !== 200 || typeof token !== "string" || !token)
      throw new VaultError(`Vault login to auth/${m} with role ${role} failed (HTTP ${r.status})${vaultErrors(r.json)}`, r.status);
    this.token = token;
    this.onToken(token);
    return { ttl: Number(a.lease_duration ?? 0), policies: Array.isArray(a.policies) ? a.policies.map(String) : [], accessor: String(a.accessor ?? "") };
  }

  /** auth/token/revoke-self. Throws VaultError(status) when Vault refuses; the token is forgotten either way. */
  async revokeSelf(): Promise<void> {
    if (!this.token) return;
    try {
      const r = await this.request("POST", "auth/token/revoke-self");
      if (r.status !== 204 && r.status !== 200) throw new VaultError(`HTTP ${r.status}`, r.status);
    } finally {
      this.token = "";
    }
  }

  /** KV v2 read; null on 404 (no such record yet). */
  async kvRead(mount: string, path: string): Promise<{ data: Record<string, unknown>; version: number } | null> {
    const p = `${safePath(mount, "kv mount")}/data/${safePath(path, "secret path")}`;
    const r = await this.request("GET", p);
    if (r.status === 404) return null;
    if (r.status !== 200) {
      const detail = vaultErrors(r.json);
      throw new VaultError(`GET /v1/${p} failed (HTTP ${r.status})${detail}${hint(r.status, detail)}`, r.status);
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const d = (r.json as any)?.data;
    return { data: (d?.data && typeof d.data === "object" ? d.data : {}) as Record<string, unknown>, version: Number(d?.metadata?.version ?? 0) };
  }

  /** KV v2 write with check-and-set: cas 0 = only if it does not exist, N = only if the current version is N. → the new version. */
  async kvWriteCas(mount: string, path: string, data: Record<string, unknown>, cas: number): Promise<number> {
    if (!Number.isInteger(cas) || cas < 0) throw new Error("cas must be a non-negative integer");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const j = (await this.call("POST", `${safePath(mount, "kv mount")}/data/${safePath(path, "secret path")}`, { options: { cas }, data })) as any;
    return Number(j?.data?.version ?? 0);
  }

  /** Transit key metadata (for the exportable / plaintext-backup guard) and its public keys. */
  async transitKey(mount: string, key: string): Promise<TransitKey> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const j = (await this.call("GET", `${safePath(mount, "transit path")}/keys/${safePath(key, "transit key")}`)) as any;
    const d = j?.data ?? {};
    const keys = (d.keys && typeof d.keys === "object" ? d.keys : {}) as Record<string, unknown>;
    return {
      type: String(d.type ?? ""),
      // fail closed: a response without the flag (or a non-boolean) counts as exportable
      exportable: d.exportable !== false,
      allowPlaintextBackup: d.allow_plaintext_backup !== false,
      latestVersion: Number(d.latest_version ?? 0),
      publicKeyPem: (v: number) => {
        const e = keys[String(v)];
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return e && typeof e === "object" && typeof (e as any).public_key === "string" ? (e as any).public_key : "";
      },
    };
  }

  /** Transit sign of base64 input → `vault:v<N>:<b64>` and N. */
  async transitSign(mount: string, key: string, inputB64: string, o: TransitSignOptions = {}): Promise<{ signature: string; keyVersion: number }> {
    const hash = o.hashAlgorithm ?? "sha2-256";
    const body: Record<string, unknown> = { input: inputB64 };
    if (o.prehashed) body.prehashed = true;
    if (o.marshalingAlgorithm) body.marshaling_algorithm = o.marshalingAlgorithm;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const j = (await this.call("POST", `${safePath(mount, "transit path")}/sign/${safePath(key, "transit key")}/${hash}`, body)) as any;
    const sig: string = j?.data?.signature ?? "";
    const m = /^vault:v(\d+):[A-Za-z0-9+/=_-]+$/.exec(sig);
    if (!m) throw new VaultError("transit sign: unexpected signature format (want vault:v<N>:<base64>)", 0);
    return { signature: sig, keyVersion: Number(m[1]) };
  }
}

export interface LoginCore {
  getIDToken(audience?: string): Promise<string>;
  setSecret(value: string): void;
  info(message: string): void;
}

/** A loopback host (127.0.0.1/8, ::1, localhost): the only hosts VAULT_ALLOW_HTTP may reach over http. */
export function isLoopbackUrl(u: string): boolean {
  try {
    const h = new URL(u).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return h === "localhost" || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
  } catch { return false; }
}

/**
 * Login with the job's GitHub OIDC token. Masks the JWT the moment it exists and the client token the
 * moment the login returns — both before this function (or anything after it) logs a line.
 * env: VAULT_URL, VAULT_AUTH_PATH (default github-jwt), VAULT_ROLE, VAULT_AUDIENCE (empty → GitHub's
 * default audience), VAULT_NAMESPACE, VAULT_CA_CERT (PEM or base64 PEM), VAULT_ALLOW_HTTP (self-test only: http:// to a
 * LOOPBACK host only — a copied env cannot send the JWT and the token over plain http to a remote Vault).
 */
export async function loginFromEnv(core: LoginCore, env: NodeJS.ProcessEnv, http?: Http): Promise<Vault> {
  const ca = (env.VAULT_CA_CERT || "").trim();
  const vault = new Vault(env.VAULT_URL || "", {
    http: http ?? (ca ? caHttp(ca) : fetchHttp),
    namespace: env.VAULT_NAMESPACE || "",
    allowHttp: env.VAULT_ALLOW_HTTP === "true" && isLoopbackUrl(env.VAULT_URL || ""),
    onToken: (t) => core.setSecret(t),
  });
  const mount = env.VAULT_AUTH_PATH || "github-jwt";
  const role = (env.VAULT_ROLE || "").trim();
  if (!role) throw new Error("vault-role is required");
  const aud = (env.VAULT_AUDIENCE || "").trim();
  const jwt = aud ? await core.getIDToken(aud) : await core.getIDToken();
  core.setSecret(jwt);
  const r = await vault.login(mount, role, jwt);
  core.info(`🔐 Vault login ok: role ${role} on auth/${safePath(mount, "vault auth path")}${aud ? ` · aud ${aud}` : ""} · ttl ${r.ttl}s · policies ${r.policies.filter((p) => p !== "default").join(",") || "(default only)"}`);
  return vault;
}
