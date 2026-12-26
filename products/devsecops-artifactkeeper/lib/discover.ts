// 🧭 changed files → the units (one per YAML file) this run plans, each validated offline first.
//   <root>/internal/<format>.yaml   scope internal   (platform-level remotes, one file per format)
//   <root>/customers/<domain>.yaml  scope customers  (a customer domain's locals and virtuals)
// `.yml` is accepted too; the same unit in both is an error.
// A change under <root>/schema/ makes every unit a unit. A deleted unit file is reported, never planned: an import
// never deletes, so removing repositories goes through the ops dispatch.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { check, crossFileDuplicates, readUnit, type Finding } from "./document.ts";
import type { Ctx, Scope, Unit, UnitFile } from "./types.ts";

export const SCOPES: Scope[] = ["internal", "customers"];

const trim = (root: string) => root.replace(/\/+$/, "");
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function unitOf(path: string, root: string): Unit | null {
  const m = path.match(new RegExp(`^${escape(trim(root))}/(internal|customers)/([^/]+)\\.ya?ml$`));
  return m ? { scope: m[1] as Scope, unit: m[2], file: path } : null;
}

/** Files that name the same scope/unit (docker.yaml and docker.yml). */
export function duplicateUnits(present: Unit[]): string[] {
  const seen = new Map<string, string>();
  const out: string[] = [];
  for (const u of present) {
    const id = `${u.scope}/${u.unit}`;
    if (seen.has(id)) out.push(u.file);
    else seen.set(id, u.file);
  }
  return out;
}

export interface Selection { units: Unit[]; deleted: string[]; all: boolean }

const sortUnits = (u: Unit[]) =>
  [...u].sort((a, b) => SCOPES.indexOf(a.scope) - SCOPES.indexOf(b.scope) || a.unit.localeCompare(b.unit));

/** changed (null = everything) + removed paths + every unit file present → the units to plan. */
export function select(changed: string[] | null, removed: string[], present: Unit[], root: string): Selection {
  const deleted = removed.filter((p) => unitOf(p, root));
  const all = changed === null || changed.some((p) => p.startsWith(`${trim(root)}/schema/`));
  if (all) return { units: sortUnits(present), deleted, all: true };
  const want = new Set(changed.filter((p) => !removed.includes(p)));
  return { units: sortUnits(present.filter((u) => want.has(u.file))), deleted, all: false };
}

export function presentUnits(root: string): Unit[] {
  const out: Unit[] = [];
  for (const scope of SCOPES) {
    const dir = join(root, scope);
    if (!existsSync(dir)) continue;
    for (const n of readdirSync(dir).sort()) {
      const u = unitOf(`${trim(root)}/${scope}/${n}`, root);
      if (u) out.push(u);
    }
  }
  return out;
}

interface ChangedFile { filename: string; status: string; previous_filename?: string }

/** A rename counts its old path as removed and its new path as changed. */
export function fromFiles(list: ChangedFile[]): { changed: string[]; removed: string[] } {
  return {
    changed: list.filter((f) => f.status !== "removed").map((f) => f.filename),
    removed: [
      ...list.filter((f) => f.status === "removed").map((f) => f.filename),
      ...list.filter((f) => f.previous_filename).map((f) => f.previous_filename!),
    ],
  };
}

async function changedPaths({ github, context }: Ctx): Promise<{ changed: string[] | null; removed: string[]; how: string }> {
  const override = process.env.CHANGED_FILES?.trim();
  if (override) return { changed: override.split(/\s+/).filter(Boolean), removed: [], how: "the changed-files input" };
  const { owner, repo } = context.repo;
  if (context.eventName === "pull_request" || context.eventName === "pull_request_target") {
    const n = context.payload.pull_request.number;
    const list = await github.paginate(github.rest.pulls.listFiles, { owner, repo, pull_number: n, per_page: 100 });
    return { ...fromFiles(list), how: `PR #${n}` };
  }
  if (context.eventName === "push") {
    const branch = String(context.ref).replace(/^refs\/heads\//, "");
    const dflt = context.payload.repository?.default_branch;
    const zero = /^0+$/.test(String(context.payload.before ?? ""));
    // a branch other than the default is planned against the default branch: everything its PR would merge
    const base = branch !== dflt ? dflt : zero ? null : context.payload.before;
    if (!base) return { changed: null, removed: [], how: "a new default branch (everything)" };
    const r = await github.rest.repos.compareCommitsWithBasehead({ owner, repo, basehead: `${base}...${context.sha}` });
    return { ...fromFiles(r.data.files ?? []), how: `${String(base).slice(0, 12)}...${String(context.sha).slice(0, 7)}` };
  }
  return { changed: null, removed: [], how: `${context.eventName} (everything)` };
}

export default async function run(ctx: Ctx): Promise<void> {
  const { core } = ctx;
  const root = trim(process.env.ROOT || "artifactkeeper");
  const present = presentUnits(root);
  const { changed, removed, how } = await changedPaths(ctx);
  const sel = select(changed, removed, present, root);

  const loaded: { file: string; doc: UnitFile }[] = [];
  const findings: (Finding & { file: string })[] = [];
  for (const u of present) {
    try {
      loaded.push({ file: u.file, doc: readUnit(u.file) });
    } catch (e) {
      findings.push({ file: u.file, level: "error", key: "(file)", message: (e as Error).message });
    }
  }
  for (const f of duplicateUnits(present)) findings.push({ file: f, level: "error", key: "(file)", message: "the same unit as a .yaml and a .yml file: keep one" });
  for (const u of sel.units) {
    const l = loaded.find((x) => x.file === u.file);
    if (l) for (const f of check(u.scope, u.unit, l.doc)) findings.push({ file: u.file, ...f });
  }
  for (const f of crossFileDuplicates(loaded)) findings.push({ file: "(all files)", ...f });

  const lines = [
    `## 🧭 Artifact Keeper — units (${how})`,
    "",
    sel.units.length
      ? "| scope | unit | file |\n|---|---|---|\n" + sel.units.map((u) => `| ${u.scope} | ${u.unit} | \`${u.file}\` |`).join("\n")
      : "_No unit changed._",
    "",
  ];
  if (sel.deleted.length)
    lines.push(`⚠️ Deleted unit file(s): ${sel.deleted.map((d) => `\`${d}\``).join(", ")}. An import never deletes: their repositories stay until the ops dispatch removes them.`, "");
  if (findings.length)
    lines.push("| | file | key | finding |\n|---|---|---|---|\n" + findings.map((f) => `| ${f.level === "error" ? "❌" : "⚠️"} | \`${f.file}\` | \`${f.key}\` | ${f.message} |`).join("\n"), "");
  await core.summary.addRaw(lines.join("\n"), true).write();
  for (const f of findings) (f.level === "error" ? core.error : core.warning)(`${f.file} ${f.key}: ${f.message}`);
  for (const d of sel.deleted) core.warning(`${d} was deleted: its repositories stay (an import never deletes)`);

  core.setOutput("units", JSON.stringify(sel.units));
  core.setOutput("count", sel.units.length);
  core.setOutput("has-units", sel.units.length ? "true" : "false");
  const errs = findings.filter((f) => f.level === "error").length;
  if (errs) core.setFailed(`${errs} unit finding(s) — see the summary`);
}
