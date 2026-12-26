// 📋 The plan and apply actions' steps. One unit per job:
//   prepare     the unit's YAML → its import document (JSON, our own fields stripped) and the `ak` argument arrays
//   exportArgs  after a live plan: the repositories it updates → `ak admin config export --repositories …` (the plan
//               names changed FIELDS only; the export gives their current values for the report)
//   record      the plan (live: ak's stdout; fixtures: <fixtures>/<scope>/<unit>.plan.json) + the current values →
//               <out-dir>/<scope>__<unit>.json (UnitResult) + <scope>__<unit>.md (the unit's report fragment)
//   applied     after `ak admin config apply --yes` (or simulated with fixtures): the apply's summary
// `not_in_document` is expected to be long (a unit document names one file's repositories, never all of Keeper's)
// and is not work: an import never deletes.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { writeDocument } from "./document.ts";
import { unitDetails, unitHeadline } from "./report.ts";
import type { ConfigPlan, Ctx, Scope, Unit, UnitResult } from "./types.ts";

const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

/** Parse the CLI's JSON (the server's ConfigPlan, or a `{plan: …}` wrapper); null when it is not a plan. */
export function parsePlan(text: string): ConfigPlan | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const p: any = v && typeof v === "object" && "plan" in (v as object) ? (v as any).plan : v;
  if (!p || typeof p !== "object" || typeof p.applicable !== "boolean") return null;
  return {
    create: list(p.create),
    update: Array.isArray(p.update) ? p.update.map((u: { key: unknown; changes: unknown }) => ({ key: String(u?.key), changes: list(u?.changes) })) : [],
    unchanged: list(p.unchanged),
    not_in_document: list(p.not_in_document),
    missing_secrets: list(p.missing_secrets),
    errors: list(p.errors),
    applicable: p.applicable,
    applied: typeof p.applied === "boolean" ? p.applied : undefined,
  };
}

/** An export document (`{repositories: [...]}`, or a bare array) → its repositories by key; null when unreadable. */
export function parseExport(text: string): Record<string, Record<string, unknown>> | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const repos: any = Array.isArray(v) ? v : (v as any)?.repositories;
  if (!Array.isArray(repos)) return null;
  const out: Record<string, Record<string, unknown>> = {};
  for (const r of repos) if (r && typeof r === "object" && typeof r.key === "string") out[r.key] = r;
  return out;
}

export const hasWork = (p: ConfigPlan): boolean => p.create.length + p.update.length > 0;

export function toResult(
  unit: Unit, stdout: string, exitCode: number, source: UnitResult["source"],
  desired: Record<string, unknown>[], current: UnitResult["current"],
): UnitResult {
  const plan = parsePlan(stdout);
  const base = { unit, source, exit_code: exitCode, desired, current };
  if (!plan) return { ...base, plan: null, has_work: false, applicable: false, error: `ak exited ${exitCode} without a plan` };
  const problems = [...plan.errors, ...plan.missing_secrets.map((s) => `missing secret ${s}`)];
  return { ...base, plan, has_work: hasWork(plan), applicable: plan.applicable, error: plan.applicable ? "" : problems.join("; ") || "not applicable" };
}

export const resultName = (u: Unit): string => `${u.scope}__${u.unit}`;

const SAFE = /^[A-Za-z0-9._-]+$/;
/** The unit from the action's inputs; scope and unit become file names, so both are checked. */
export function unitFromEnv(env: Record<string, string | undefined>): Unit {
  const scope = env.SCOPE as Scope;
  if (scope !== "internal" && scope !== "customers") throw new Error(`scope must be internal or customers (got ${JSON.stringify(env.SCOPE)})`);
  const unit = env.UNIT_NAME || "";
  if (!SAFE.test(unit) || unit.startsWith(".")) throw new Error(`unit must be a file name of [A-Za-z0-9._-] (got ${JSON.stringify(unit)})`);
  if (!env.UNIT_FILE) throw new Error("file is required");
  return { scope, unit, file: env.UNIT_FILE };
}

/** live: Keeper is called; fixtures: plans come from files; offline: neither (validate only). */
export function sourceOf(url: string, fixtures: string): "live" | "fixtures" | "offline" {
  return fixtures ? "fixtures" : url ? "live" : "offline";
}

const workDir = (u: Unit) => join(process.env.RUNNER_TEMP || tmpdir(), `ak-${resultName(u)}`);

/** Step 1 (plan and apply): write the import document; output its path, the mode and the `ak` argument arrays. */
export async function prepare({ core }: Ctx): Promise<void> {
  let unit: Unit;
  try {
    unit = unitFromEnv(process.env);
  } catch (e) {
    return core.setFailed((e as Error).message);
  }
  const mode = sourceOf(process.env.AK_URL || "", process.env.PLAN_FIXTURES_DIR || "");
  if (mode === "live" && process.env.TOKEN_SET !== "true") return core.setFailed(`${unit.scope}/${unit.unit}: url is set but token is empty — pass the Keeper API token`);
  const dir = workDir(unit);
  let path: string;
  let keys: string[];
  try {
    const w = writeDocument(unit.file, dir);
    path = w.path;
    keys = w.doc.repositories.map((r) => String(r.key));
  } catch (e) {
    return core.setFailed(`${unit.file}: ${(e as Error).message}`);
  }
  core.setOutput("mode", mode);
  core.setOutput("document", path);
  core.setOutput("keys", keys.join(","));
  core.setOutput("plan-args", JSON.stringify(["admin", "config", "plan", path]));
  core.setOutput("apply-args", JSON.stringify(["admin", "config", "apply", "--yes", path]));
  core.setOutput("plan-file", join(dir, "plan.json"));
  core.setOutput("export-file", join(dir, "export.json"));
  if (mode === "offline")
    await core.summary.addRaw(`### 💤 ${unit.scope} · ${unit.unit} — offline: \`url\` and \`plan-fixtures-dir\` are empty, the unit was validated, not planned\n`, true).write();
}

/** Step 2 (live plan only): the repositories the plan updates → the export arguments (empty when none). */
export function exportArgsFor(plan: ConfigPlan | null, file: string): string {
  const keys = plan ? plan.update.map((u) => u.key) : [];
  return keys.length ? JSON.stringify(["admin", "config", "export", "--repositories", keys.join(","), "-o", file]) : "";
}

export async function exportArgs({ core }: Ctx): Promise<void> {
  const planFile = process.env.PLAN_FILE || "";
  const plan = planFile && existsSync(planFile) ? parsePlan(readFileSync(planFile, "utf8")) : null;
  core.setOutput("export-args", exportArgsFor(plan, process.env.EXPORT_FILE || ""));
}

function readIf(path: string): string | null {
  return path && existsSync(path) ? readFileSync(path, "utf8") : null;
}

/** The plan and the current values this step reads: live from ak's files, fixtures from the fixture directory. */
export function inputsFor(unit: Unit, env: Record<string, string | undefined>): { stdout: string; exitCode: number; current: UnitResult["current"]; source: UnitResult["source"] } {
  const fixtures = env.PLAN_FIXTURES_DIR || "";
  if (fixtures) {
    const plan = readIf(join(fixtures, unit.scope, `${unit.unit}.plan.json`));
    if (plan === null) throw new Error(`no fixture plan ${join(fixtures, unit.scope, `${unit.unit}.plan.json`)}`);
    const exp = readIf(join(fixtures, unit.scope, `${unit.unit}.export.json`));
    return { stdout: plan, exitCode: 0, current: exp === null ? null : parseExport(exp), source: "fixtures" };
  }
  const exp = env.EXPORT_EXIT_CODE === "0" ? readIf(env.EXPORT_FILE || "") : null;
  return {
    stdout: readIf(env.PLAN_FILE || "") ?? "",
    exitCode: Number(env.EXIT_CODE || "1"),
    current: exp === null ? null : parseExport(exp),
    source: "live",
  };
}

/** Step 3: the result file + the report fragment + the step summary. */
export default async function record({ core }: Ctx): Promise<void> {
  let unit: Unit;
  let r: UnitResult;
  try {
    unit = unitFromEnv(process.env);
    const doc = JSON.parse(readFileSync(process.env.DOCUMENT || "", "utf8"));
    const i = inputsFor(unit, process.env);
    if (i.source === "fixtures") core.notice(`${unit.scope}/${unit.unit}: fixture plan from ${process.env.PLAN_FIXTURES_DIR} (no Keeper call)`);
    if (i.source === "live" && process.env.EXPORT_EXIT_CODE && process.env.EXPORT_EXIT_CODE !== "0")
      core.warning(`${unit.scope}/${unit.unit}: ak admin config export exited ${process.env.EXPORT_EXIT_CODE}; the report shows changed field names without values`);
    r = toResult(unit, i.stdout, i.exitCode, i.source, doc.repositories ?? [], i.current);
  } catch (e) {
    return core.setFailed((e as Error).message);
  }
  const outDir = process.env.OUT_DIR || "ak-plan";
  mkdirSync(outDir, { recursive: true });
  const md = `${unitHeadline(r)}\n\n${unitDetails(r)}`;
  writeFileSync(join(outDir, `${resultName(unit)}.json`), JSON.stringify(r, null, 2));
  writeFileSync(join(outDir, `${resultName(unit)}.md`), md);
  await core.summary.addRaw(`## 📋 Artifact Keeper ${process.env.STAGE || "plan"}: \`${unit.scope}\` · \`${unit.unit}\`\n\n${md}\n`, true).write();
  core.setOutput("has-work", r.has_work ? "true" : "false");
  core.setOutput("applicable", r.applicable ? "true" : "false");
  core.setOutput("result-file", join(outDir, `${resultName(unit)}.json`));
  if (!r.applicable) core.setFailed(`${unit.scope}/${unit.unit}: ${r.error}`);
}

/** Step 4 (apply): summarize what `ak admin config apply --yes` reported; fixtures → a simulated apply. */
export async function applied({ core }: Ctx): Promise<void> {
  const unit = unitFromEnv(process.env);
  if (process.env.PLAN_FIXTURES_DIR) {
    await core.summary.addRaw(`### 🧪 simulated apply — \`${unit.scope}\` · \`${unit.unit}\` (fixtures: no Keeper call)\n`, true).write();
    return;
  }
  if (process.env.HAS_WORK !== "true") {
    await core.summary.addRaw(`### 📝 \`${unit.scope}\` · \`${unit.unit}\` — the re-plan has no work: nothing applied\n`, true).write();
    return;
  }
  const exitCode = Number(process.env.EXIT_CODE || "1");
  const plan = parsePlan(readIf(process.env.APPLY_FILE || "") ?? "");
  const lines = [`### 🚀 applied — \`${unit.scope}\` · \`${unit.unit}\`: ak exited ${exitCode}`, ""];
  if (plan) lines.push(`${plan.create.length} created · ${plan.update.length} changed · ${plan.unchanged.length} unchanged${plan.applied === false ? " · ⚠️ the server reports applied: false" : ""}`);
  else lines.push("_ak's output was not a plan document._");
  if (plan?.errors.length) lines.push("", ...plan.errors.map((e) => `- ❌ ${e}`));
  await core.summary.addRaw(lines.join("\n") + "\n", true).write();
  if (exitCode !== 0) core.setFailed(`${unit.scope}/${unit.unit}: ak admin config apply exited ${exitCode}`);
  else if (plan && plan.applied === false) core.warning(`${unit.scope}/${unit.unit}: ak exited 0 but the output reports applied: false (output shape not verified against a live Keeper)`);
}
