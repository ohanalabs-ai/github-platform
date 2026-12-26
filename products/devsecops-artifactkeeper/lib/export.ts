// 📤 ops `export`: Keeper's live repositories (`ak admin config export`) → one YAML unit file per unit, so a repository
// of units can be seeded from the instance and its first plan is empty.
//   a remote                    → internal/<format>.yaml
//   a local or virtual          → customers/<domain>.yaml, the domain read from its key <format>-<domain>-<level>:
//                                 one of `customer-domains` whose dashed form matches, else a two-label domain
//                                 (planeo-dev → planeo.dev)
//   anything else               → listed in the summary for a human to place (never guessed)
// A placed repository whose key breaks the naming rule gets `naming: legacy` (a warning, not an error), so the seeded
// files pass discover; findings that are not about naming are listed. The files are written with stringify(), which
// emits exactly the strict subset parse() reads.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { check, dashed, level, parseKey, type Finding } from "./document.ts";
import { parseExport } from "./plan.ts";
import { cell } from "./report.ts";
import { stringify } from "./yaml.ts";
import type { Ctx, Repository, Scope, UnitFile } from "./types.ts";

export interface Placement { files: Record<string, UnitFile>; unplaced: { key: string; reason: string }[]; findings: (Finding & { file: string })[] }

export const HEADER = "# Exported from Artifact Keeper by devsecops-artifactkeeper ops export. One unit: edit, open a PR, the plan shows the change.\n";

const TWO_LABELS = /^[a-z0-9]+-[a-z0-9]+$/;

/** Where one repository goes: a unit file path relative to the root, or why it cannot be placed. */
export function placeOf(r: Record<string, unknown>, customerDomains: string[]): { scope: Scope; unit: string } | { reason: string } {
  const key = String(r.key ?? "");
  const format = typeof r.format === "string" ? r.format : "";
  if (!format) return { reason: "no format" };
  const lv = level(String(r.repo_type ?? ""));
  if (lv === "remote") return { scope: "internal", unit: format };
  if (lv !== "local" && lv !== "virtual") return { reason: `repo_type ${JSON.stringify(r.repo_type)} is not local, remote or virtual` };
  const parsed = parseKey(key, format);
  if (!parsed) return { reason: `a ${lv} whose key is not ${format}-<domain>-${lv}: its customer cannot be read from the key` };
  const known = customerDomains.find((d) => dashed(d) === parsed.domain);
  if (known) return { scope: "customers", unit: known };
  if (TWO_LABELS.test(parsed.domain)) return { scope: "customers", unit: parsed.domain.replace("-", ".") };
  return { reason: `domain ${parsed.domain} is ambiguous (more than two labels): pass it in customer-domains` };
}

/** The export → unit files (paths relative to the root), the unplaced keys, and what offline validation says. */
export function place(exported: Record<string, Record<string, unknown>>, customerDomains: string[]): Placement {
  const files: Record<string, UnitFile> = {};
  const unplaced: Placement["unplaced"] = [];
  for (const key of Object.keys(exported).sort()) {
    const r = { ...exported[key] };
    const where = placeOf(r, customerDomains);
    if ("reason" in where) {
      unplaced.push({ key, reason: where.reason });
      continue;
    }
    const path = `${where.scope}/${where.unit}.yaml`;
    (files[path] ??= { schema_version: 1, repositories: [] }).repositories.push(r as Repository);
  }
  const findings: Placement["findings"] = [];
  for (const [path, doc] of Object.entries(files)) {
    const [scope, name] = [path.split("/")[0] as Scope, path.split("/")[1].replace(/\.yaml$/, "")];
    const errs = check(scope, name, doc).filter((f) => f.level === "error");
    // legacy only where every error is a naming finding; anything else stays an error and is reported
    for (const r of doc.repositories) {
      const mine = errs.filter((f) => f.key === r.key);
      if (mine.length && mine.every((f) => f.naming)) r.naming = "legacy";
    }
    for (const f of check(scope, name, doc)) findings.push({ file: path, ...f });
  }
  return { files, unplaced, findings };
}

export function summaryMarkdown(p: Placement, source: string): string {
  const lines = [`## 📤 Artifact Keeper export — ${source}`, ""];
  const files = Object.entries(p.files);
  lines.push(files.length ? "| unit file | repositories | marked `naming: legacy` |\n|---|---|---|" : "_No repository placed._");
  for (const [path, doc] of files)
    lines.push(`| \`${path}\` | ${doc.repositories.length} | ${doc.repositories.filter((r) => r.naming === "legacy").map((r) => `\`${r.key}\``).join(", ") || "—"} |`);
  lines.push("");
  if (p.unplaced.length) {
    lines.push(`### ✋ ${p.unplaced.length} repository(ies) to place by hand`, "", "| key | why |", "|---|---|");
    for (const u of p.unplaced) lines.push(`| \`${u.key}\` | ${cell(u.reason)} |`);
    lines.push("");
  }
  if (p.findings.length) {
    lines.push("### Offline validation of the written files", "", "| | file | key | finding |", "|---|---|---|---|");
    for (const f of p.findings) lines.push(`| ${f.level === "error" ? "❌" : "⚠️"} | \`${f.file}\` | \`${f.key}\` | ${cell(f.message)} |`);
    lines.push("");
  }
  return lines.join("\n");
}

/** Step 1 of the ops action: validate the operation, output the `ak` arguments. */
export async function prepare({ core }: Ctx): Promise<void> {
  const op = process.env.OP || "";
  if (op !== "export") return core.setFailed(`op ${JSON.stringify(op)} is not available yet (this release: export; rename and delete are a later change)`);
  const repos = (process.env.REPOSITORIES || "").split(/[\s,]+/).filter(Boolean);
  for (const r of repos) if (!/^[A-Za-z0-9._-]+$/.test(r)) return core.setFailed(`repositories: ${JSON.stringify(r)} is not a repository key`);
  const fixture = process.env.EXPORT_FIXTURE || "";
  if (!fixture && !process.env.AK_URL) return core.setFailed("export needs url + token (or export-file, an export already on disk)");
  if (!fixture && process.env.TOKEN_SET !== "true") return core.setFailed("url is set but token is empty — pass the Keeper API token");
  const file = fixture || join(process.env.RUNNER_TEMP || tmpdir(), "ak-ops", "export.json");
  mkdirSync(dirname(file), { recursive: true });
  core.setOutput("live", fixture ? "false" : "true");
  core.setOutput("export-file", file);
  core.setOutput("args", JSON.stringify(["admin", "config", "export", ...(repos.length ? ["--repositories", repos.join(",")] : []), "-o", file]));
}

/** Step 2: the export → unit files under out-dir; summary; outputs files (JSON array) and unplaced (count). */
export default async function run({ core }: Ctx): Promise<void> {
  if (process.env.LIVE === "true" && process.env.EXIT_CODE !== "0") return core.setFailed(`ak admin config export exited ${process.env.EXIT_CODE}`);
  const file = process.env.EXPORT_FILE || "";
  const exported = parseExport(readFileSync(file, "utf8"));
  if (!exported) return core.setFailed(`${file} is not an export document ({repositories: [...]})`);
  const customers = (process.env.CUSTOMER_DOMAINS || "").split(/[\s,]+/).filter(Boolean);
  const p = place(exported, customers);
  const outDir = process.env.OUT_DIR || "artifactkeeper";
  const written: string[] = [];
  for (const [path, doc] of Object.entries(p.files)) {
    const full = join(outDir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, HEADER + stringify(doc));
    written.push(full);
  }
  await core.summary.addRaw(summaryMarkdown(p, process.env.LIVE === "true" ? "live instance" : `file ${file}`), true).write();
  for (const u of p.unplaced) core.warning(`${u.key}: not placed — ${u.reason}`);
  core.setOutput("files", JSON.stringify(written));
  core.setOutput("unplaced", p.unplaced.length);
}
