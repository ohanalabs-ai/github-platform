// 📄 One unit file → the document `ak admin config plan|apply` takes, and the offline checks every unit passes first.
//
// Naming rule (owner, 2026-12-25): <format>-<domain>-<level>.
//   format — Keeper's format name (docker, maven, npm, pypi, nuget, go, generic, …), the repository's own `format`
//   domain — dots → dashes, at least two labels (planeo-dev, apache-org, us-docker-pkg-dev)
//              customers/<domain>.json: the customer's domain (planeo.dev → planeo-dev)
//              internal/<format>.json:  the upstream's domain, a label-boundary suffix of its host
//                                       (registry-1.docker.io → docker-io, repo.maven.apache.org → apache-org)
//   level  — local | remote | virtual, the repository's own `repo_type`
// A repository marked `"naming": "legacy"` predates the rule: its naming findings are warnings, not errors.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Repository, Scope, UnitFile } from "./types.ts";

export const LEVELS = ["local", "remote", "virtual"] as const;
// internal/<file>.json → the format its repositories must have, where the file name is not the format itself
export const FILE_FORMAT_ALIASES: Record<string, string> = { golang: "go" };
// fields of ours, never sent to Keeper
export const OWN_FIELDS = ["renamed_from", "naming"] as const;

export interface Finding { level: "error" | "warning"; key: string; message: string }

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
  if (doc?.schema_version !== 1) err("(file)", `schema_version must be 1 (got ${JSON.stringify(doc?.schema_version)})`);
  if (!Array.isArray(doc?.repositories)) {
    err("(file)", "`repositories` must be an array");
    return out;
  }
  const seen = new Set<string>();
  const customerDomain = scope === "customers" ? dashed(unit) : "";
  const fileFormat = scope === "internal" ? FILE_FORMAT_ALIASES[unit] ?? unit : "";
  for (const r of doc.repositories as Repository[]) {
    const key = typeof r?.key === "string" ? r.key : "(no key)";
    if (seen.has(key)) err(key, "duplicate key in this file");
    seen.add(key);
    if (typeof r?.format !== "string" || !r.format) { err(key, "`format` is required"); continue; }
    const lv = level(String(r.repo_type ?? ""));
    if (!(LEVELS as readonly string[]).includes(lv)) { err(key, `repo_type must be local, remote or virtual (got ${JSON.stringify(r.repo_type)})`); continue; }
    if (scope === "internal" && lv !== "remote") err(key, "internal/ holds remotes only; a customer's local or virtual goes in customers/<domain>.json");
    if (scope === "customers" && lv === "remote") err(key, "customers/ holds locals and virtuals only; remotes are internal (internal/<format>.json)");
    if (scope === "internal" && r.format !== fileFormat) err(key, `format ${r.format} does not belong in internal/${unit}.json (expects ${fileFormat})`);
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
      for (const m of r.members ?? []) {
        const mp = parseKey(String(m?.key ?? ""), r.format);
        if (!mp) naming.push(`member ${m?.key} is not a ${r.format}-<domain>-<level> key`);
        else if (mp.level === "virtual") naming.push(`member ${m.key} is a virtual; members are locals and remotes`);
        else if (mp.level === "local" && scope === "customers" && mp.domain !== customerDomain)
          naming.push(`member ${m.key} is another customer's local`);
      }
    }
    for (const n of naming) out.push({ level: r.naming === "legacy" ? "warning" : "error", key, message: n });
  }
  return out;
}

/** Keys that appear in more than one unit file (a key is global in Keeper). */
export function crossFileDuplicates(files: { file: string; doc: UnitFile }[]): Finding[] {
  const where = new Map<string, string[]>();
  for (const { file, doc } of files)
    for (const r of Array.isArray(doc?.repositories) ? doc.repositories : []) where.set(r.key, [...(where.get(r.key) ?? []), file]);
  return [...where].filter(([, fs]) => fs.length > 1).map(([key, fs]) => ({ level: "error" as const, key, message: `defined in ${fs.join(" and ")}` }));
}

/** The import document for one unit: our own fields stripped. */
export function toDocument(doc: UnitFile): { schema_version: number; repositories: Record<string, unknown>[] } {
  return {
    schema_version: doc.schema_version,
    repositories: doc.repositories.map((r) => {
      const copy: Record<string, unknown> = { ...r };
      for (const f of OWN_FIELDS) delete copy[f];
      return copy;
    }),
  };
}

/** Read a unit file, write its import document to <dir>/document.json, return that path. */
export function writeDocument(unitFile: string, dir: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "document.json");
  writeFileSync(path, JSON.stringify(toDocument(JSON.parse(readFileSync(unitFile, "utf8"))), null, 2));
  return path;
}
