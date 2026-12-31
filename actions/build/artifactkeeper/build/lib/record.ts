// 🧾 Build records in Artifact Keeper: the logic behind the build/create, build/artifacts-add and build/update actions
// and the record-run action. Pure functions first (tested by record.test.ts), then the
// github-script entry points. No npm dependency; Node 24 strips the type annotations.
//
// `ak` itself is installed and run by the capability (../../install.ts, ../../run.ts): these functions only build the
// argument ARRAY it receives (never a shell string) and read its JSON output. The token never appears here: run.ts
// hands it to `ak` through AK_TOKEN and masks it.
//
// Flags verified against artifact-keeper-cli v1.12.0 src/commands/builds.rs (`BuildsCommand`):
//   ak builds create <NAME> --number <i32> [--agent] [--vcs-branch] [--vcs-revision] [--vcs-url] [--vcs-message]
//                           [--metadata <JSON object>] [--started-at <RFC 3339>]
//   ak builds update <ID> --status <s> [--finished-at <RFC 3339>]
//   ak builds add-artifacts <ID> --artifact name:path:sha256:size_bytes[:module]   (repeatable, required)
// Every flag is passed as `--flag=value`, so a value that starts with `-` is never read as a flag, and the positional
// name comes after `--`.
import { readFileSync } from "node:fs";
import type { Ctx } from "../../types.ts";

export const SCHEMA = "build-record.v1";
export const STATUSES = ["pending", "running", "success", "failed", "cancelled"] as const;
export type Status = (typeof STATUSES)[number];
/** Keeper's `build_number` is an i32 (CreateBuildRequest.build_number). */
export const I32_MAX = 2147483647;

export const LIMITS = {
  metadataBytes: 64 * 1024, // the whole --metadata argument (one argv string; Linux caps one at 128 KiB)
  needsBytes: 512 * 1024, // toJSON(needs) carries every job's outputs; only `result` is read
  attestationsBytes: 16 * 1024,
  scanBytes: 8 * 1024,
  artifactsBytes: 256 * 1024,
  artifacts: 200,
  attestations: 20,
  scanCounts: 16,
  jobs: 500,
  name: 200,
  artifactName: 256,
  path: 1024,
  module: 128,
  message: 4096,
  text: 512,
  url: 2048,
};

// ── text ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
// C0/C1 controls, line/paragraph separators and the bidi overrides/isolates ("trojan source").
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
const HAS_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

/** Free text (names, branch, commit message): controls removed, capped by code points (never splits a surrogate). */
export function clean(v: unknown, max: number, keepNewlines = false): string {
  let s = String(v ?? "");
  s = keepNewlines ? s.replace(/\r\n?/g, "\n") : s.replace(/[\t\n\r]+/g, " ");
  s = s.replace(CONTROL, "").trim();
  const cps = Array.from(s);
  return cps.length > max ? cps.slice(0, max).join("") : s;
}

/** Shapes of credentials that must never land in a build record (the record is readable by anyone with read access). */
const SECRET_SHAPES = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}/, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}/, // a JWT (an OIDC token, a Keeper access token)
  /\bhv[sbr]\.[A-Za-z0-9_-]{20,}/, // Vault / OpenBao tokens
  /\b(AKIA|ASIA)[A-Z0-9]{16}\b/, // AWS access key ids
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /(^|[\s/"'])(secret|kv)\/data\//, // a Vault KV v2 path
];
export function looksSecret(s: string): boolean {
  return SECRET_SHAPES.some((re) => re.test(s));
}

function noSecret(s: string, what: string): string {
  if (looksSecret(s)) throw new Error(`${what} looks like a credential or a Vault path; a build record never carries one`);
  return s;
}

/** A structured value (path, id, name in a spec): rejected, not cleaned, when it holds a control character. */
function strict(v: unknown, what: string, max: number, opts: { colon?: boolean; required?: boolean } = {}): string {
  const s = String(v ?? "").trim();
  if (!s) {
    if (opts.required === false) return "";
    throw new Error(`${what} is empty`);
  }
  if (HAS_CONTROL.test(s)) throw new Error(`${what} holds a control or bidi character`);
  if (!opts.colon && s.includes(":")) throw new Error(`${what} may not contain ':' (the artifact spec separator)`);
  if (Array.from(s).length > max) throw new Error(`${what} is longer than ${max} characters`);
  return noSecret(s, what);
}

export function utf8Bytes(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

/** JSON.parse under a byte cap; the error never echoes the (untrusted) content. */
export function parseJsonCapped(raw: string, maxBytes: number, what: string): unknown {
  const n = utf8Bytes(raw);
  if (n > maxBytes) throw new Error(`${what} is ${n} bytes, over the ${maxBytes}-byte cap`);
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`${what} is not valid JSON`);
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// ── values ───────────────────────────────────────────────────────────────────────────────────────────────────────────
/**
 * The Keeper build number. Keeper stores an i32, so this is `github.run_number` (per workflow, small, increasing).
 * NEVER `github.run_id`: run ids (e.g. 52752025742) overflow an i32. run_id and run_attempt go into the metadata.
 */
export function buildNumber(v: unknown): number {
  const s = String(v ?? "").trim();
  if (!/^\d{1,10}$/.test(s)) throw new Error(`build number must be a positive integer (github.run_number), got '${clean(s, 24)}'`);
  const n = Number(s);
  if (n < 1 || n > I32_MAX) {
    throw new Error(`build number ${n} is outside 1..${I32_MAX} (Keeper's build_number is an i32): pass github.run_number, never github.run_id`);
  }
  return n;
}

/** A sha256 as Keeper's artifact spec wants it: exactly 64 hex characters, no `sha256:` prefix. Lower-cased. */
export function sha256Hex(v: unknown, what = "sha256"): string {
  const s = String(v ?? "").trim();
  if (/^sha256:/i.test(s)) throw new Error(`${what}: give the 64 hex characters without the 'sha256:' prefix`);
  if (!/^[0-9a-fA-F]{64}$/.test(s)) throw new Error(`${what} must be 64 hex characters`);
  return s.toLowerCase();
}

/** An image digest from a build output: `sha256:<hex>` or `<hex>` → the 64 hex characters. */
export function digestHex(v: unknown, what = "image digest"): string {
  return sha256Hex(String(v ?? "").trim().replace(/^sha256:/i, ""), what);
}

const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
export function buildId(v: unknown): string {
  const s = String(v ?? "").trim();
  if (!UUID.test(s)) throw new Error("build id must be a UUID (the build/create action's build-id output)");
  return s.toLowerCase();
}

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
export function timestamp(v: unknown, what: string): string {
  const s = String(v ?? "").trim();
  if (!RFC3339.test(s) || Number.isNaN(Date.parse(s))) throw new Error(`${what} must be an RFC 3339 time like 2026-01-15T12:00:00Z`);
  return s;
}

export function status(v: unknown): Status {
  const s = String(v ?? "").trim() as Status;
  if (!STATUSES.includes(s)) throw new Error(`status must be one of ${STATUSES.join(", ")}`);
  return s;
}

/** An https URL without credentials (the Keeper instance, a VCS or attestation URL). */
export function httpsUrl(v: unknown, what: string): string {
  const s = String(v ?? "").trim();
  if (HAS_CONTROL.test(s) || s.length > LIMITS.url) throw new Error(`${what} is not a usable URL`);
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new Error(`${what} is not a URL`);
  }
  if (u.protocol !== "https:") throw new Error(`${what} must be https`);
  if (u.username || u.password) throw new Error(`${what} may not carry credentials`);
  return noSecret(s, what);
}

// ── artifacts ────────────────────────────────────────────────────────────────────────────────────────────────────────
export interface Artifact { name: string; path: string; sha256: string; size_bytes: number; module?: string }

function sizeBytes(v: unknown, what: string): number {
  const s = String(v ?? "").trim();
  if (!/^\d{1,16}$/.test(s) || !Number.isSafeInteger(Number(s))) throw new Error(`${what} must be a non-negative integer number of bytes`);
  return Number(s);
}

export function artifact(a: { name?: unknown; path?: unknown; sha256?: unknown; size_bytes?: unknown; module?: unknown }, i = 0): Artifact {
  const at = `artifact ${i + 1}`;
  const out: Artifact = {
    name: strict(a.name, `${at} name`, LIMITS.artifactName),
    path: strict(a.path, `${at} path`, LIMITS.path),
    sha256: sha256Hex(a.sha256, `${at} sha256`),
    size_bytes: sizeBytes(a.size_bytes, `${at} size_bytes`),
  };
  const module = strict(a.module, `${at} module`, LIMITS.module, { required: false });
  if (module) out.module = module;
  return out;
}

/** The `--artifact` value: name:path:sha256:size_bytes[:module]. No field holds a ':' (validated), so it splits back exactly. */
export function artifactSpec(a: Artifact): string {
  return [a.name, a.path, a.sha256, String(a.size_bytes), ...(a.module ? [a.module] : [])].join(":");
}

function specToArtifact(spec: string, i: number): Artifact {
  const parts = spec.trim().split(":");
  if (parts.length === 5 && /^sha256$/i.test(parts[2])) throw new Error(`artifact ${i + 1}: give the sha256 without the 'sha256:' prefix`);
  if (parts.length < 4 || parts.length > 5) throw new Error(`artifact ${i + 1} must be name:path:sha256:size_bytes[:module]`);
  const [name, path, sha256, size_bytes, module] = parts;
  return artifact({ name, path, sha256, size_bytes, module }, i);
}

/** The artifacts input: a JSON array (spec strings or {name,path,sha256,size_bytes,module}) or one spec per line. */
export function parseArtifacts(raw: string): Artifact[] {
  const text = String(raw ?? "").trim();
  if (!text) throw new Error("artifacts is empty");
  let items: unknown[];
  if (text.startsWith("[")) {
    const v = parseJsonCapped(text, LIMITS.artifactsBytes, "artifacts");
    if (!Array.isArray(v)) throw new Error("artifacts must be a JSON array");
    items = v;
  } else {
    if (utf8Bytes(text) > LIMITS.artifactsBytes) throw new Error(`artifacts is over the ${LIMITS.artifactsBytes}-byte cap`);
    items = text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  }
  if (!items.length) throw new Error("artifacts lists no artifact");
  if (items.length > LIMITS.artifacts) throw new Error(`artifacts lists ${items.length}, over the cap of ${LIMITS.artifacts} per call`);
  return items.map((it, i) => {
    if (typeof it === "string") return specToArtifact(it, i);
    if (isObject(it)) return artifact(it, i);
    throw new Error(`artifact ${i + 1} must be a spec string or an object`);
  });
}

// ── ak argument arrays ───────────────────────────────────────────────────────────────────────────────────────────────
export interface CreateInput {
  name: unknown;
  number: unknown;
  agent?: unknown;
  startedAt?: unknown;
  vcsUrl?: unknown;
  vcsRevision?: unknown;
  vcsBranch?: unknown;
  vcsMessage?: unknown;
  metadata?: unknown;
}

/** `metadata`: a JSON object (ak refuses anything else) under the cap. Returns its compact form. */
export function metadataArg(raw: unknown): string {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  const v = parseJsonCapped(s, LIMITS.metadataBytes, "metadata");
  if (!isObject(v)) throw new Error("metadata must be a JSON object");
  const out = JSON.stringify(v);
  if (utf8Bytes(out) > LIMITS.metadataBytes) throw new Error(`metadata is over the ${LIMITS.metadataBytes}-byte cap`);
  return noSecret(out, "metadata");
}

export function createArgs(o: CreateInput): string[] {
  const name = noSecret(clean(o.name, LIMITS.name), "name");
  if (!name) throw new Error("name is empty");
  const args = ["builds", "create", `--number=${buildNumber(o.number)}`];
  const agent = noSecret(clean(o.agent, LIMITS.text), "agent");
  if (agent) args.push(`--agent=${agent}`);
  if (String(o.startedAt ?? "").trim()) args.push(`--started-at=${timestamp(o.startedAt, "started-at")}`);
  if (String(o.vcsUrl ?? "").trim()) args.push(`--vcs-url=${httpsUrl(o.vcsUrl, "vcs-url")}`);
  const rev = String(o.vcsRevision ?? "").trim();
  if (rev) {
    if (!/^[0-9a-fA-F]{7,64}$/.test(rev)) throw new Error("vcs-revision must be a commit SHA (7 to 64 hex characters)");
    args.push(`--vcs-revision=${rev.toLowerCase()}`);
  }
  const branch = noSecret(clean(o.vcsBranch, LIMITS.text), "vcs-branch");
  if (branch) args.push(`--vcs-branch=${branch}`);
  const message = noSecret(clean(o.vcsMessage, LIMITS.message, true), "vcs-message");
  if (message) args.push(`--vcs-message=${message}`);
  const meta = metadataArg(o.metadata);
  if (meta) args.push(`--metadata=${meta}`);
  args.push("--", name); // the positional NAME, after `--`: a name starting with '-' stays a name
  return args;
}

export function addArtifactsArgs(id: unknown, artifacts: Artifact[]): string[] {
  if (!artifacts.length) throw new Error("no artifact to add");
  return ["builds", "add-artifacts", buildId(id), ...artifacts.map((a) => `--artifact=${artifactSpec(a)}`)];
}

export function updateArgs(id: unknown, s: unknown, finishedAt?: unknown): string[] {
  const args = ["builds", "update", buildId(id), `--status=${status(s)}`];
  if (String(finishedAt ?? "").trim()) args.push(`--finished-at=${timestamp(finishedAt, "finished-at")}`);
  return args;
}

/** The build id from `ak builds create` stdout: the server's JSON (AK_FORMAT=json) or the bare id (quiet). */
export function parseBuildId(stdout: string): string {
  const s = String(stdout ?? "").trim();
  if (!s) throw new Error("ak builds create printed nothing");
  if (UUID.test(s)) return s.toLowerCase();
  let v: unknown;
  try {
    v = JSON.parse(s);
  } catch {
    throw new Error("ak builds create did not print JSON or an id");
  }
  if (!isObject(v)) throw new Error("ak builds create printed JSON without an id");
  return buildId(v.id);
}

// ── the caller's run ─────────────────────────────────────────────────────────────────────────────────────────────────
export interface StatusVerdict { status: Status; reason: string; results: Record<string, string> }

/**
 * toJSON(needs) of the caller's record job → the build's final status:
 *   any `failure` (or an unknown result) → failed · else any `cancelled` → cancelled ·
 *   else at least one `success` → success · every job `skipped` → cancelled (nothing was built).
 */
export function statusFromNeeds(raw: string): StatusVerdict {
  const v = parseJsonCapped(String(raw ?? "").trim() || "{}", LIMITS.needsBytes, "needs-json");
  if (!isObject(v)) throw new Error("needs-json must be the object ${{ toJSON(needs) }}");
  const names = Object.keys(v);
  if (!names.length) throw new Error("needs-json lists no job: give the record job `needs: [<every job of the run>]` and pass toJSON(needs)");
  const results: Record<string, string> = {};
  for (const n of names) {
    const j = v[n];
    results[clean(n, LIMITS.name)] = isObject(j) && typeof j.result === "string" ? j.result : "unknown";
  }
  const all = Object.values(results);
  const known = new Set(["success", "failure", "cancelled", "skipped"]);
  const bad = Object.entries(results).filter(([, r]) => r === "failure" || !known.has(r)).map(([n]) => n);
  if (bad.length) return { status: "failed", reason: `failed: ${bad.join(", ")}`, results };
  const cancelled = Object.entries(results).filter(([, r]) => r === "cancelled").map(([n]) => n);
  if (cancelled.length) return { status: "cancelled", reason: `cancelled: ${cancelled.join(", ")}`, results };
  if (all.every((r) => r === "skipped")) return { status: "cancelled", reason: "every needed job was skipped: nothing was built", results };
  return { status: "success", reason: `${all.filter((r) => r === "success").length} succeeded, ${all.filter((r) => r === "skipped").length} skipped`, results };
}

export interface SkipFacts { keeperUrl: string; eventName: string; headRepo?: string; repository: string; tokenSet?: boolean }

/**
 * Why the record is skipped ("" → record it). An invalid keeper-url, or a keeper-url without a token, is an error, not
 * a skip: the caller's job fetches the token (e.g. from Vault) before this action — this action never fetches one.
 */
export function skipReason(f: SkipFacts): string {
  if (!String(f.keeperUrl ?? "").trim()) return "keeper-url is empty: nothing is recorded";
  httpsUrl(f.keeperUrl, "keeper-url");
  if ((f.eventName === "pull_request" || f.eventName === "pull_request_target") && (f.headRepo || "") !== f.repository) {
    return "a pull request from a fork: its code is untrusted and it gets no secrets";
  }
  if (f.tokenSet === false) throw new Error("keeper-token is empty: the caller's job must fetch a Keeper token (e.g. from Vault) and pass it");
  return "";
}

// ── metadata (build-record.v1) ───────────────────────────────────────────────────────────────────────────────────────
export interface JobRecord { name: string; conclusion: string; url: string; started_at: string | null; completed_at: string | null }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function jobsFromApi(list: any[]): JobRecord[] {
  return (Array.isArray(list) ? list : []).slice(0, LIMITS.jobs).map((j) => ({
    name: clean(j?.name, LIMITS.name),
    conclusion: clean(j?.conclusion || j?.status || "unknown", 32),
    url: typeof j?.html_url === "string" && j.html_url.startsWith("https://") ? clean(j.html_url, LIMITS.url) : "",
    started_at: typeof j?.started_at === "string" && RFC3339.test(j.started_at) ? j.started_at : null,
    completed_at: typeof j?.completed_at === "string" && RFC3339.test(j.completed_at) ? j.completed_at : null,
  }));
}

/** The earliest job start of the run: the build's started_at. */
export function startedAt(jobs: JobRecord[]): string {
  const ts = jobs.map((j) => j.started_at).filter((t): t is string => !!t).sort((a, b) => Date.parse(a) - Date.parse(b));
  return ts[0] || "";
}

export interface RunFacts {
  run_url: string; run_id: number; run_attempt: number; run_number: number; workflow_ref: string; job_workflow_ref: string;
  event: string; ref: string; sha: string; actor: string;
}

export interface MetadataInput {
  run: RunFacts;
  jobs: JobRecord[];
  imageRef?: string; imageDigest?: string;
  sbomFormat?: string; sbomSha256?: string; sbomArtifactName?: string;
  attestationsJson?: string; scanJson?: string;
}

function attestations(raw: string): unknown[] | undefined {
  if (!raw.trim()) return undefined;
  const v = parseJsonCapped(raw.trim(), LIMITS.attestationsBytes, "attestations-json");
  if (!Array.isArray(v)) throw new Error("attestations-json must be a JSON array");
  if (v.length > LIMITS.attestations) throw new Error(`attestations-json lists ${v.length}, over the cap of ${LIMITS.attestations}`);
  return v.map((a, i) => {
    if (!isObject(a)) throw new Error(`attestation ${i + 1} must be an object`);
    const out: Record<string, unknown> = {
      kind: noSecret(clean(a.kind, 64), `attestation ${i + 1} kind`),
      id: noSecret(clean(a.id, LIMITS.text), `attestation ${i + 1} id`),
    };
    if (a.url !== undefined && a.url !== null && a.url !== "") out.url = httpsUrl(a.url, `attestation ${i + 1} url`);
    if (a.rekor_log_index !== undefined && a.rekor_log_index !== null && a.rekor_log_index !== "") {
      const n = Number(a.rekor_log_index);
      if (!Number.isSafeInteger(n) || n < 0) throw new Error(`attestation ${i + 1} rekor_log_index must be a non-negative integer`);
      out.rekor_log_index = n;
    }
    if (!out.kind) throw new Error(`attestation ${i + 1} has no kind`);
    return out; // any other key is dropped
  });
}

function scan(raw: string): Record<string, unknown> | undefined {
  if (!raw.trim()) return undefined;
  const v = parseJsonCapped(raw.trim(), LIMITS.scanBytes, "scan-json");
  if (!isObject(v)) throw new Error("scan-json must be a JSON object {scanner, counts}");
  const counts: Record<string, number> = {};
  const c = isObject(v.counts) ? v.counts : {};
  const keys = Object.keys(c);
  if (keys.length > LIMITS.scanCounts) throw new Error(`scan-json counts has ${keys.length} keys, over the cap of ${LIMITS.scanCounts}`);
  for (const k of keys) {
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(k)) throw new Error("scan-json counts keys must be lowercase words like critical, high");
    const n = Number(c[k]);
    if (!Number.isSafeInteger(n) || n < 0) throw new Error(`scan-json counts.${k} must be a non-negative integer`);
    counts[k] = n;
  }
  return { scanner: noSecret(clean(v.scanner, 64), "scan-json scanner"), counts };
}

export interface MetadataResult { json: string; bytes: number; jobsKept: number; jobsTruncated: boolean }

export function buildMetadata(m: MetadataInput): MetadataResult {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const doc: Record<string, any> = { schema: SCHEMA };
  for (const [k, v] of Object.entries(m.run)) doc[k] = typeof v === "string" ? noSecret(clean(v, LIMITS.url), k) : v;
  doc.jobs = [];
  const ref = clean(m.imageRef, LIMITS.url);
  const dig = String(m.imageDigest ?? "").trim();
  if (ref || dig) doc.image = { ref: noSecret(ref, "image-ref"), digest: dig ? `sha256:${digestHex(dig)}` : "" };
  if (String(m.sbomSha256 ?? "").trim() || String(m.sbomArtifactName ?? "").trim() || String(m.sbomFormat ?? "").trim()) {
    doc.sbom = {
      format: clean(m.sbomFormat, 64),
      sha256: String(m.sbomSha256 ?? "").trim() ? sha256Hex(m.sbomSha256, "sbom-sha256") : "",
      artifact_name: noSecret(clean(m.sbomArtifactName, LIMITS.artifactName), "sbom-artifact-name"),
    };
  }
  const att = attestations(String(m.attestationsJson ?? ""));
  if (att) doc.attestations = att;
  const sc = scan(String(m.scanJson ?? ""));
  if (sc) doc.scan = sc;

  const base = utf8Bytes(JSON.stringify(doc));
  if (base > LIMITS.metadataBytes) throw new Error(`metadata without jobs is ${base} bytes, over the ${LIMITS.metadataBytes}-byte cap`);
  // jobs fill what is left; a run with more jobs than fit keeps the first ones and says so
  const jobs: JobRecord[] = [];
  let used = base + utf8Bytes(',"jobs_truncated":true');
  for (const j of m.jobs) {
    const n = utf8Bytes(JSON.stringify(j)) + 1;
    if (used + n > LIMITS.metadataBytes) break;
    jobs.push(j);
    used += n;
  }
  doc.jobs = jobs;
  const truncated = jobs.length < m.jobs.length;
  if (truncated) doc.jobs_truncated = true;
  const json = JSON.stringify(doc);
  return { json, bytes: utf8Bytes(json), jobsKept: jobs.length, jobsTruncated: truncated };
}

/** The image's artifact spec fields: name:<keeper repo path>:<digest hex>:<size>:image. */
export function imageArtifact(o: { name?: unknown; imageRef?: unknown; keeperPath?: unknown; digest?: unknown; size?: unknown }): Artifact | null {
  const path = String(o.keeperPath ?? "").trim();
  const digest = String(o.digest ?? "").trim();
  if (!path && !digest) return null;
  if (!path || !digest) throw new Error("attaching the image needs both image-keeper-path and image-digest");
  let name = String(o.name ?? "").trim();
  if (!name) {
    // the image ref without registry, tag or digest: ghcr.io/org/app:1.0@sha256:… → app
    const repo = String(o.imageRef ?? "").split("@")[0].split("/").pop() || "";
    name = repo.split(":")[0] || "image";
  }
  return artifact({ name, path, sha256: digestHex(digest), size_bytes: String(o.size ?? "").trim() || "0", module: "image" });
}

// ── markdown ─────────────────────────────────────────────────────────────────────────────────────────────────────────
export function md(v: unknown, max = 200): string {
  return clean(v, max).replace(/[|`<>\\[\]]/g, (c) => `\\${c}`);
}

const ICON: Record<string, string> = { success: "✅", failure: "❌", failed: "❌", cancelled: "🚫", skipped: "⏭️", in_progress: "⏳" };

export interface SummaryFacts {
  skip?: string; error?: string; keeperUrl?: string; status?: string; reason?: string; name?: string; number?: string;
  buildId?: string; createOutcome?: string; artifactsOutcome?: string; updateOutcome?: string; artifacts?: number;
  jobs?: JobRecord[]; jobsTruncated?: boolean; metadataBytes?: number;
}

export function summaryMarkdown(f: SummaryFacts): string {
  const host = (() => {
    try {
      return f.keeperUrl ? new URL(f.keeperUrl).host : "";
    } catch {
      return "";
    }
  })();
  const L = ["## 🧾 Artifact Keeper build record", ""];
  if (f.error) {
    L.push(`❌ **not recorded**: ${md(f.error, 400)}`, "");
    return L.join("\n");
  }
  if (f.skip) {
    L.push(`⏭️ **skipped**: ${md(f.skip, 400)}`, "");
    return L.join("\n");
  }
  const st = f.status || "";
  L.push("| | |", "|---|---|");
  L.push(`| Status | ${ICON[st] || "❔"} \`${md(st, 20)}\`${f.reason ? ` (${md(f.reason, 300)})` : ""} |`);
  L.push(`| Keeper | \`${md(host, 120)}\` |`);
  L.push(`| Build | \`${md(f.name)}\` #${md(f.number, 12)} |`);
  L.push(`| Build id | ${f.buildId ? `\`${md(f.buildId, 40)}\`` : "—"} |`);
  L.push(`| Steps | create ${md(f.createOutcome || "—", 12)} · artifacts ${md(f.artifactsOutcome || "—", 12)} · update ${md(f.updateOutcome || "—", 12)} |`);
  L.push(`| Artifacts | ${f.artifacts ?? 0} |`);
  L.push(`| Metadata | ${f.metadataBytes ?? 0} bytes, \`${SCHEMA}\`${f.jobsTruncated ? " (jobs truncated to fit the cap)" : ""} |`);
  L.push("");
  const jobs = f.jobs || [];
  if (jobs.length) {
    L.push("| Job | Conclusion |", "|---|---|");
    for (const j of jobs.slice(0, 50)) {
      const name = j.url ? `[${md(j.name)}](${j.url.replace(/[()\s]/g, encodeURIComponent)})` : md(j.name);
      L.push(`| ${name} | ${ICON[j.conclusion] || "❔"} ${md(j.conclusion, 20)} |`);
    }
    if (jobs.length > 50) L.push(`| … ${jobs.length - 50} more | |`);
    L.push("");
  }
  if (f.createOutcome && f.createOutcome !== "success") L.push("❌ The build was not created: see the 🧾 create step log.", "");
  else if (f.updateOutcome && f.updateOutcome !== "success") L.push("⚠️ The build was created but its final status was not set: it stays `running` in Keeper.", "");
  return L.join("\n");
}

// ── github-script entry points ───────────────────────────────────────────────────────────────────────────────────────
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Script = Ctx & { core: Ctx["core"] & { summary?: any; warning?(m: string): void } };
const env = (k: string): string => process.env[k] || "";

async function writeSummary(core: Script["core"], markdown: string): Promise<void> {
  if (core.summary) await core.summary.addRaw(markdown, true).write();
}

/** build/create, step 1: the inputs → the ak argument array (output `args`). */
export async function prepareCreate({ core }: Script): Promise<void> {
  try {
    const args = createArgs({
      name: env("BUILD_NAME"), number: env("BUILD_NUMBER"), agent: env("AGENT"), startedAt: env("STARTED_AT"),
      vcsUrl: env("VCS_URL"), vcsRevision: env("VCS_REVISION"), vcsBranch: env("VCS_BRANCH"), vcsMessage: env("VCS_MESSAGE"),
      metadata: env("METADATA"),
    });
    core.setOutput("args", JSON.stringify(args));
  } catch (e) {
    core.setFailed(`build/create: ${(e as Error).message}`);
  }
}

/** build/create, last step: ak's stdout → output `build-id`. */
export async function readBuildId({ core }: Script): Promise<void> {
  try {
    const id = parseBuildId(readFileSync(env("OUTPUT_FILE"), "utf8"));
    core.setOutput("build-id", id);
    core.info(`build id ${id}`);
  } catch (e) {
    core.setFailed(`build/create: ${(e as Error).message}`);
  }
}

/** build/artifacts-add, step 1. */
export async function prepareArtifacts({ core }: Script): Promise<void> {
  try {
    const list = parseArtifacts(env("ARTIFACTS"));
    core.setOutput("args", JSON.stringify(addArtifactsArgs(env("BUILD_ID"), list)));
    core.setOutput("count", list.length);
  } catch (e) {
    core.setFailed(`build/artifacts-add: ${(e as Error).message}`);
  }
}

/** build/update, step 1. An empty finished-at is "now" for a final status (success, failed, cancelled). */
export async function prepareUpdate({ core }: Script): Promise<void> {
  try {
    const s = status(env("STATUS"));
    const fin = env("FINISHED_AT") || (s === "pending" || s === "running" ? "" : new Date().toISOString());
    core.setOutput("args", JSON.stringify(updateArgs(env("BUILD_ID"), s, fin)));
    core.setOutput("status", s);
  } catch (e) {
    core.setFailed(`build/update: ${(e as Error).message}`);
  }
}

/** record-run's 🧭 decide step: skip or record, and the status from the caller's needs. */
export async function decide({ core }: Script): Promise<void> {
  let reason: string;
  try {
    reason = skipReason({ keeperUrl: env("KEEPER_URL"), eventName: env("EVENT_NAME"), headRepo: env("HEAD_REPO"), repository: env("REPOSITORY"), tokenSet: env("KEEPER_TOKEN_SET") !== "false" });
  } catch (e) {
    await writeSummary(core, summaryMarkdown({ error: (e as Error).message }));
    return core.setFailed((e as Error).message);
  }
  if (reason) {
    core.setOutput("record", "false");
    core.setOutput("reason", reason);
    core.info(`skipped: ${reason}`);
    await writeSummary(core, summaryMarkdown({ skip: reason }));
    return;
  }
  try {
    const v = statusFromNeeds(env("NEEDS_JSON"));
    core.setOutput("record", "true");
    core.setOutput("status", v.status);
    core.setOutput("reason", v.reason);
    core.info(`the run's status: ${v.status} (${v.reason})`);
  } catch (e) {
    await writeSummary(core, summaryMarkdown({ error: (e as Error).message }));
    core.setFailed((e as Error).message);
  }
}

/** record-run's 🧾 collect step: the run's jobs (Actions API), the metadata, the create inputs, the image artifact. */
export async function collect({ core, github, context }: Script): Promise<void> {
  try {
    const runId = Number(env("GITHUB_RUN_ID"));
    const attempt = Number(env("GITHUB_RUN_ATTEMPT") || "1");
    const number = buildNumber(env("GITHUB_RUN_NUMBER"));
    const [owner, repo] = env("GITHUB_REPOSITORY").split("/");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let raw: any[] = [];
    try {
      raw = await github.paginate(github.rest.actions.listJobsForWorkflowRunAttempt, { owner, repo, run_id: runId, attempt_number: attempt, per_page: 100 });
    } catch (e) {
      core.warning?.(`could not list the run's jobs (needs actions: read): ${(e as Error).message}`);
    }
    const jobs = jobsFromApi(raw);
    const server = env("GITHUB_SERVER_URL") || "https://github.com";
    const run: RunFacts = {
      run_url: `${server}/${owner}/${repo}/actions/runs/${runId}/attempts/${attempt}`,
      run_id: runId, run_attempt: attempt, run_number: number,
      workflow_ref: env("GITHUB_WORKFLOW_REF"), job_workflow_ref: env("JOB_WORKFLOW_REF"),
      event: env("GITHUB_EVENT_NAME"), ref: env("GITHUB_REF"), sha: env("GITHUB_SHA"), actor: env("GITHUB_ACTOR"),
    };
    const meta = buildMetadata({
      run, jobs, imageRef: env("IMAGE_REF"), imageDigest: env("IMAGE_DIGEST"),
      sbomFormat: env("SBOM_FORMAT"), sbomSha256: env("SBOM_SHA256"), sbomArtifactName: env("SBOM_ARTIFACT_NAME"),
      attestationsJson: env("ATTESTATIONS_JSON"), scanJson: env("SCAN_JSON"),
    });
    const img = imageArtifact({ name: env("IMAGE_ARTIFACT_NAME"), imageRef: env("IMAGE_REF"), keeperPath: env("IMAGE_KEEPER_PATH"), digest: env("IMAGE_DIGEST"), size: env("IMAGE_SIZE") });
    const pr = context?.payload?.pull_request;
    const message = pr ? pr.title : context?.payload?.head_commit?.message || "";
    core.setOutput("metadata", meta.json);
    core.setOutput("metadata-bytes", meta.bytes);
    core.setOutput("jobs", JSON.stringify(jobs.slice(0, meta.jobsKept)));
    core.setOutput("jobs-truncated", String(meta.jobsTruncated));
    core.setOutput("build-name", clean(env("BUILD_NAME") || `${owner}/${repo}/${env("GITHUB_WORKFLOW")}`, LIMITS.name));
    core.setOutput("build-number", number);
    core.setOutput("started-at", startedAt(jobs));
    core.setOutput("vcs-url", `${server}/${owner}/${repo}`);
    core.setOutput("vcs-branch", env("GITHUB_HEAD_REF") || env("GITHUB_REF_NAME"));
    core.setOutput("vcs-message", clean(message, LIMITS.message, true));
    core.setOutput("artifacts", img ? JSON.stringify([artifactSpec(img)]) : "");
    core.info(`metadata ${meta.bytes} bytes, ${meta.jobsKept} job(s)${meta.jobsTruncated ? " (truncated)" : ""}${img ? ", 1 image artifact" : ""}`);
  } catch (e) {
    await writeSummary(core, summaryMarkdown({ error: (e as Error).message }));
    core.setFailed((e as Error).message);
  }
}

/** record-run's 📋 summary step (if: always()). A skip or a validation error already summarized itself. */
export async function summary({ core }: Script): Promise<void> {
  if (env("RECORD") !== "true") return;
  let jobs: JobRecord[] = [];
  try {
    jobs = JSON.parse(env("JOBS") || "[]");
  } catch {
    jobs = [];
  }
  let artifacts = 0;
  try {
    artifacts = env("ARTIFACTS") ? (JSON.parse(env("ARTIFACTS")) as unknown[]).length : 0;
  } catch {
    artifacts = 0;
  }
  await writeSummary(core, summaryMarkdown({
    keeperUrl: env("KEEPER_URL"), status: env("STATUS"), reason: env("REASON"), name: env("BUILD_NAME"), number: env("BUILD_NUMBER"),
    buildId: env("BUILD_ID"), createOutcome: env("CREATE_OUTCOME"), artifactsOutcome: env("ARTIFACTS_OUTCOME"), updateOutcome: env("UPDATE_OUTCOME"),
    artifacts: env("ARTIFACTS_OUTCOME") === "success" ? artifacts : 0, jobs, jobsTruncated: env("JOBS_TRUNCATED") === "true",
    metadataBytes: Number(env("METADATA_BYTES") || "0"),
  }));
}
