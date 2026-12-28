// 🔄 vault rotate-secret — ported from PR 43's actions/vault/rotate.ts onto the shared client (client.ts), run by
// actions/github-script:
//   validate inputs → obtain the new value (generate N random bytes, or NEW_VALUE from a caller secret), masked →
//   GitHub OIDC → Vault JWT login (JWT and token masked) → read the KV v2 record (its version; every current value
//   masked) → write with check-and-set on that version (a concurrent rotation fails instead of being overwritten)
//   → optional repository_dispatch carrying the path and the new version ONLY → revoke the token in `finally`.
//
// Never prints, outputs or dispatches a value, old or new. The previous value stays in KV v2's version history
// (rollback: `vault kv rollback -version=<previous-version>`); the record's other fields are kept (KEEP_FIELDS).
//
// env: VAULT_URL VAULT_AUTH_PATH VAULT_ROLE VAULT_AUDIENCE VAULT_CA_CERT VAULT_NAMESPACE KV_MOUNT SECRET_PATH FIELD
//      SOURCE (generate|input) LENGTH ENCODING (base64|base64url|hex) NEW_VALUE KEEP_FIELDS DISPATCH_REPOSITORY
//      DISPATCH_EVENT (+ GITHUB_SERVER_URL GITHUB_REPOSITORY GITHUB_RUN_ID for the summary)
// outputs: version, previous-version
import { randomBytes } from "node:crypto";
import { loginFromEnv, safePath, type Http, type Vault } from "./client.ts";

// Minimal shapes of what actions/github-script injects (type-only).
export interface Core {
  getIDToken(audience?: string): Promise<string>;
  setSecret(value: string): void;
  setOutput(name: string, value: string | number): void;
  setFailed(message: string): void;
  info(message: string): void;
  warning(message: string): void;
  summary: { addRaw(text: string, addEOL?: boolean): { write(): Promise<unknown> } };
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface Ctx { core: Core; github?: any; exec?: any; context?: any }

export function generate(length: number, encoding: string): string {
  if (!Number.isInteger(length) || length < 16 || length > 1024) throw new Error("length must be an integer number of random BYTES in [16, 1024]");
  const b = randomBytes(length);
  switch (encoding) {
    case "base64": return b.toString("base64");
    case "base64url": return b.toString("base64url");
    case "hex": return b.toString("hex");
    default: throw new Error(`encoding must be base64 | base64url | hex (got ${JSON.stringify(encoding)})`);
  }
}

export function checkField(field: string): string {
  if (!/^[A-Za-z0-9_.-]+$/.test(field)) throw new Error(`field must match [A-Za-z0-9_.-]+ (got ${JSON.stringify(field)})`);
  return field;
}

/** The record to write: the old record's other fields (keepFields) + the rotated field. */
export function nextRecord(current: Record<string, unknown> | undefined, field: string, value: string, keepFields: boolean): Record<string, unknown> {
  checkField(field);
  return { ...(keepFields ? current ?? {} : {}), [field]: value };
}

/** owner/name → [owner, name]. */
export function parseRepo(repo: string): [string, string] {
  const m = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec((repo || "").trim());
  if (!m) throw new Error(`dispatch-repository must be owner/name (got ${JSON.stringify(repo)})`);
  return [m[1], m[2]];
}

/** What the receiver learns: where to read and which version — never the value. */
export function dispatchPayload(mount: string, path: string, version: number): { path: string; version: number } {
  return { path: `${mount}/${path}`, version };
}

function maskValue(core: Core, v: unknown): void {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  if (!s) return;
  core.setSecret(s);
  for (const l of s.split(/\r?\n/)) if (l.trim()) core.setSecret(l); // the runner masks line by line
}

export interface RotateReport {
  vault: string; role: string; mount: string; path: string; field: string; source: string;
  previous: number | null; version: number | null; dispatch: string; dispatched: boolean | null; revoked: boolean | null; error: string;
}

export function summaryMarkdown(r: RotateReport): string {
  const esc = (s: string) => s.replace(/\|/g, "\\|");
  const rows = [
    `| vault | \`${r.vault || "—"}\` · role \`${r.role || "—"}\` |`,
    `| record | \`${r.mount}/${r.path}\` field \`${r.field}\` |`,
    `| version | ${r.version === null ? "—" : `v${r.previous ?? 0} → **v${r.version}** (check-and-set on v${r.previous ?? 0}; the previous value stays in KV history)`} |`,
    `| value | ${r.source === "input" ? "from the caller's secret" : "generated"}, never logged |`,
    ...(r.dispatch ? [`| dispatch | \`${r.dispatch}\` ${r.dispatched === null ? "—" : r.dispatched ? "✅ (path + version only)" : "❌"} |`] : []),
    `| Vault token | ${r.revoked === null ? "not issued" : r.revoked ? "revoked ✅" : "⚠️ NOT revoked (expires with its TTL)"} |`,
  ];
  return `## 🔄 vault rotate-secret — ${r.error ? "❌ failed" : "✅ rotated"}\n\n${r.error ? `${esc(r.error)}\n\n` : ""}| | |\n|---|---|\n${rows.join("\n")}\n\n_Names and versions only: no value, token or JWT is ever printed._\n`;
}

export default async function run({ core, github }: Ctx, http?: Http): Promise<void> {
  const env = process.env;
  const r: RotateReport = {
    vault: (env.VAULT_URL || "").trim(), role: (env.VAULT_ROLE || "").trim(), mount: (env.KV_MOUNT || "").trim(), path: (env.SECRET_PATH || "").trim(),
    field: (env.FIELD || "value").trim(), source: (env.SOURCE || "generate").trim(), previous: null, version: null,
    dispatch: (env.DISPATCH_REPOSITORY || "").trim(), dispatched: null, revoked: null, error: "",
  };
  let vault: Vault | null = null;
  try {
    // everything that can be checked is checked before the login
    r.mount = safePath(r.mount, "kv-mount");
    r.path = safePath(r.path, "secret-path");
    checkField(r.field);
    const repo = r.dispatch ? parseRepo(r.dispatch) : null;
    let value: string;
    if (r.source === "generate") value = generate(Number(env.LENGTH || "32"), (env.ENCODING || "base64").trim());
    else if (r.source === "input") {
      value = env.NEW_VALUE || "";
      if (!value) throw new Error("source input needs the new-value secret");
    } else throw new Error(`source must be generate | input (got ${JSON.stringify(r.source)})`);
    maskValue(core, value);

    vault = await loginFromEnv(core, env, http);
    r.vault = vault.url;
    const current = await vault.kvRead(r.mount, r.path);
    if (current) for (const v of Object.values(current.data)) maskValue(core, v);
    const cas = current?.version ?? 0;
    r.previous = cas;
    if (current && current.data[r.field] === value) throw new Error("the new value equals the current one — nothing rotated");
    const version = await vault.kvWriteCas(r.mount, r.path, nextRecord(current?.data, r.field, value, (env.KEEP_FIELDS || "").trim().toLowerCase() !== "false"), cas);
    r.version = version;
    core.setOutput("version", String(version));
    core.setOutput("previous-version", String(cas));
    core.info(`🔄 ${r.mount}/${r.path} field ${r.field}: v${cas} → v${version} (check-and-set on v${cas})`);

    if (repo) {
      r.dispatched = false;
      const eventType = (env.DISPATCH_EVENT || "vault-secret-rotated").trim();
      try {
        await github.rest.repos.createDispatchEvent({ owner: repo[0], repo: repo[1], event_type: eventType, client_payload: dispatchPayload(r.mount, r.path, version) });
      } catch (e) {
        throw new Error(`rotated to v${version}, but the repository_dispatch to ${r.dispatch} failed: ${(e as Error).message}`);
      }
      r.dispatched = true;
      core.info(`📣 repository_dispatch ${eventType} → ${r.dispatch} (path + version only)`);
    }
  } catch (e) {
    r.error = (e as Error).message;
  } finally {
    if (vault) {
      try {
        await vault.revokeSelf();
        r.revoked = true;
      } catch (e) {
        r.revoked = false;
        core.warning(`Vault token revoke-self failed (it still expires with its TTL): ${(e as Error).message}`);
      }
    }
    await core.summary.addRaw(summaryMarkdown(r), true).write();
    if (r.error) core.setFailed(`rotate-secret: ${r.error}`);
  }
}
