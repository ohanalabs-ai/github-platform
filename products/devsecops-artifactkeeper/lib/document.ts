// 📄 One unit file → the document `ak admin config plan|apply` takes, and the offline checks every unit passes first.
//
// Naming rule (owner, 2026-12-25): <format>-<domain>-<level>.
//   format — Keeper's format name (docker, maven, npm, pypi, nuget, go, generic, …), the repository's own `format`
//   domain — dots → dashes, at least two labels (planeo-dev, apache-org, us-docker-pkg-dev)
//              customers/<domain>.yaml: the customer's domain (planeo.dev → planeo-dev)
//              internal/<format>.yaml:  the upstream's domain, a label-boundary suffix of its host
//                                       (registry-1.docker.io → docker-io, repo.maven.apache.org → apache-org)
//   level  — local | remote | virtual, the repository's own `repo_type`
// A repository marked `naming: legacy` predates the rule: its naming findings are warnings, not errors.
//
// Fields: ConfigRepository has `deny_unknown_fields` (backend v1.13.2 services/config_document.rs), so an unknown
// field fails here, offline, naming the file and the key, instead of as an import error. Our own fields
// (OWN_FIELDS) are stripped before `ak` sees the document.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "./yaml.ts";
import type { Repository, Scope, UnitFile } from "./types.ts";

export const LEVELS = ["local", "remote", "virtual"] as const;
// internal/<file>.json → the format its repositories must have, where the file name is not the format itself
export const FILE_FORMAT_ALIASES: Record<string, string> = { golang: "go" };
// fields of ours, never sent to Keeper
export const OWN_FIELDS = ["renamed_from", "naming"] as const;
// ConfigRepository (v1.13.2): required, then optional
export const REQUIRED_FIELDS = ["key", "name", "format", "repo_type", "visibility"] as const;
export const OPTIONAL_FIELDS = [
  "description", "format_key", "upstream_url", "upstream_url_credentials", "allow_public_with_upstream_credentials",
  "quota_bytes", "promotion_only", "versioning_enabled", "custom_user_agent", "curation_enabled",
  "curation_default_action", "curation_source_repository_key", "members", "upstream_mode", "cache_ttl_seconds",
  "on_upstream_not_found", "stale_if_error_grace_seconds", "upstream_filter", "routing_rules", "egress_proxy",
  "upstream_auth", "npm_scope_policy",
] as const;
export const DOCUMENT_FIELDS = ["schema_version", "exported_at", "producer", "repositories"] as const;
const KNOWN = new Set<string>([...REQUIRED_FIELDS, ...OPTIONAL_FIELDS, ...OWN_FIELDS]);

export interface Finding { level: "error" | "warning"; key: string; message: string; /** a naming-rule finding */ naming?: boolean }

export const dashed = (s: string): string => s.toLowerCase().replace(/\./g, "-");
const DOMAIN_RE = /^[a-z0-9]+(?:-[a-z0-9]+)+$/;

export function level(repoType: string): string {
  return repoType === "hosted" ? "local" : repoType; // Keeper accepts `hosted` as an alias of `local` (#4157)
}

/** key → {domain, level}, or null when it does not have the shape <format>-<domain>-<level>. */
export function parseKey(key: string, format: string): { domain: string; level: string } | null {
  const lv = LEVELS.find((l) => key.endsWith(`-${l}`));
  if (!lv || !key.startsWith(`${format}-`)) return null;
  const domain = key.slice(format.length + 1, key.length - lv.length - 1);
  return DOMAIN_RE.test(domain) ? { domain, level: lv } : null;
}

export function upstreamHost(url: string | null | undefined): string {
  if (!url) return "";
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

/** true when `domain` is the dashed host, or a suffix of it on a label boundary. */
export function domainMatchesHost(domain: string, host: string): boolean {
  const h = dashed(host);
  return h === domain || h.endsWith(`-${domain}`);
}

export function check(scope: Scope, unit: string, doc: UnitFile): Finding[] {
  const out: Finding[] = [];
  const err = (key: string, message: string) => out.push({ level: "error", key, message });
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    err("(file)", "the file must be a mapping with schema_version and repositories");
    return out;
  }
  for (const f of Object.keys(doc)) if (!(DOCUMENT_FIELDS as readonly string[]).includes(f)) err("(file)", `unknown top-level field \`${f}\` (allowed: ${DOCUMENT_FIELDS.join(", ")})`);
  if (doc.schema_version !== 1) err("(file)", `schema_version must be 1 (got ${JSON.stringify(doc.schema_version)})`);
  if (!Array.isArray(doc?.repositories)) {
    err("(file)", "`repositories` must be an array");
    return out;
  }
  const seen = new Set<string>();
  const customerDomain = scope === "customers" ? dashed(unit) : "";
  const fileFormat = scope === "internal" ? FILE_FORMAT_ALIASES[unit] ?? unit : "";
  for (const r of doc.repositories as Repository[]) {
    const key = typeof r?.key === "string" ? r.key : "(no key)";
    if (!r || typeof r !== "object" || Array.isArray(r)) { err(key, "a repository must be a mapping"); continue; }
    if (seen.has(key)) err(key, "duplicate key in this file");
    seen.add(key);
    for (const f of Object.keys(r)) if (!KNOWN.has(f)) err(key, `unknown field \`${f}\` (Keeper's ConfigRepository rejects unknown fields)`);
    for (const f of REQUIRED_FIELDS) if (typeof r[f] !== "string" || !r[f]) err(key, `\`${f}\` is required (a non-empty string)`);
    if (r.naming !== undefined && r.naming !== "legacy") err(key, `naming must be legacy when set (got ${JSON.stringify(r.naming)})`);
    if (r.members !== undefined && !Array.isArray(r.members)) err(key, "`members` must be a list");
    for (const m of Array.isArray(r.members) ? r.members : []) {
      if (!m || typeof m !== "object" || typeof m.key !== "string") { err(key, "a member must be a mapping with a `key`"); continue; }
      for (const f of Object.keys(m)) if (f !== "key" && f !== "priority") err(key, `member ${m.key}: unknown field \`${f}\` (key, priority)`);
      if (m.priority !== undefined && !Number.isInteger(m.priority)) err(key, `member ${m.key}: priority must be an integer`);
    }
    if (typeof r.format !== "string" || !r.format) continue;
    const lv = level(String(r.repo_type ?? ""));
    if (!(LEVELS as readonly string[]).includes(lv)) { err(key, `repo_type must be local, remote or virtual (got ${JSON.stringify(r.repo_type)})`); continue; }
    if (scope === "internal" && lv !== "remote") err(key, "internal/ holds remotes only; a customer's local or virtual goes in customers/<domain>.yaml");
    if (scope === "customers" && lv === "remote") err(key, "customers/ holds locals and virtuals only; remotes are internal (internal/<format>.yaml)");
    if (scope === "internal" && r.format !== fileFormat) err(key, `format ${r.format} does not belong in internal/${unit}.yaml (expects ${fileFormat})`);
    if (lv === "remote" && !upstreamHost(r.upstream_url)) err(key, "a remote needs an https upstream_url");
    if (lv !== "virtual" && Array.isArray(r.members) && r.members.length) err(key, "only a virtual has members");

    // the naming rule — findings downgrade to warnings for a repository marked legacy
    const naming: string[] = [];
    const parsed = parseKey(key, r.format);
    if (!parsed) naming.push(`key must be <format>-<domain>-<level>, e.g. ${r.format}-${scope === "customers" ? customerDomain : "example-org"}-${lv}`);
    else {
      if (parsed.level !== lv) naming.push(`key says ${parsed.level} but repo_type is ${lv}`);
      if (scope === "customers" && parsed.domain !== customerDomain) naming.push(`key's domain ${parsed.domain} is not this file's customer ${customerDomain}`);
      if (lv === "remote" && upstreamHost(r.upstream_url) && !domainMatchesHost(parsed.domain, upstreamHost(r.upstream_url)))
        naming.push(`key's domain ${parsed.domain} does not match the upstream host ${upstreamHost(r.upstream_url)}`);
    }
    if (lv === "virtual") {
      for (const m of Array.isArray(r.members) ? r.members : []) {
        const mp = parseKey(String(m?.key ?? ""), r.format);
        if (!mp) naming.push(`member ${m?.key} is not a ${r.format}-<domain>-<level> key`);
        else if (mp.level === "virtual") naming.push(`member ${m.key} is a virtual; members are locals and remotes`);
        else if (mp.level === "local" && scope === "customers" && mp.domain !== customerDomain)
          naming.push(`member ${m.key} is another customer's local`);
      }
    }
    for (const n of naming) out.push({ level: r.naming === "legacy" ? "warning" : "error", key, message: n, naming: true });
  }
  return out;
}

/** Keys that appear in more than one unit file (a key is global in Keeper). */
export function crossFileDuplicates(files: { file: string; doc: UnitFile }[]): Finding[] {
  const where = new Map<string, string[]>();
  for (const { file, doc } of files)
    for (const r of Array.isArray(doc?.repositories) ? doc.repositories : []) if (typeof r?.key === "string") where.set(r.key, [...(where.get(r.key) ?? []), file]);
  return [...where].filter(([, fs]) => fs.length > 1).map(([key, fs]) => ({ level: "error" as const, key, message: `defined in ${fs.join(" and ")}` }));
}

/** The import document for one unit: our own fields stripped. */
export function toDocument(doc: UnitFile): { schema_version: number; repositories: Record<string, unknown>[] } {
  return {
    schema_version: doc.schema_version, // exported_at / producer are informational: not sent
    repositories: doc.repositories.map((r) => {
      const copy: Record<string, unknown> = { ...r };
      for (const f of OWN_FIELDS) delete copy[f];
      return copy;
    }),
  };
}

/** Read a unit file (the strict YAML subset). Throws `<file>:<line>: <reason>`. */
export function readUnit(unitFile: string): UnitFile {
  return parse(readFileSync(unitFile, "utf8"), unitFile) as UnitFile;
}

/** Read a unit file, write its import document (JSON: `ak admin config plan` reads JSON only) to <dir>/document.json. */
export function writeDocument(unitFile: string, dir: string): { path: string; doc: ReturnType<typeof toDocument> } {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "document.json");
  const doc = toDocument(readUnit(unitFile));
  writeFileSync(path, JSON.stringify(doc, null, 2));
  return { path, doc };
}
