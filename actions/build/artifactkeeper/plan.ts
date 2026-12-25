// 📋 One unit's `ak --format json admin config plan` output → a result file the scope jobs aggregate.
// `not_in_document` is expected to be long (a unit document names one file's repositories, never all of Keeper's) and
// is not work: an import never deletes.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ConfigPlan, Ctx, Unit } from "./types.ts";

export interface UnitResult {
  unit: Unit;
  plan: ConfigPlan | null;
  exit_code: number;
  has_work: boolean;
  applicable: boolean;
  error: string;
}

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

export const hasWork = (p: ConfigPlan): boolean => p.create.length + p.update.length > 0;

export function toResult(unit: Unit, stdout: string, exitCode: number): UnitResult {
  const plan = parsePlan(stdout);
  if (!plan) return { unit, plan: null, exit_code: exitCode, has_work: false, applicable: false, error: `ak exited ${exitCode} without a plan` };
  const problems = [...plan.errors, ...plan.missing_secrets.map((s) => `missing secret ${s}`)];
  return { unit, plan, exit_code: exitCode, has_work: hasWork(plan), applicable: plan.applicable, error: plan.applicable ? "" : problems.join("; ") || "not applicable" };
}

export function unitMarkdown(r: UnitResult): string {
  const head = `### ${r.unit.scope} · ${r.unit.unit} — \`${r.unit.file}\``;
  if (!r.plan) return `${head}\n\n❌ ${r.error}`;
  const p = r.plan;
  const lines = [head, ""];
  if (!r.applicable) lines.push(`❌ not applicable: ${r.error}`, "");
  lines.push(`**${p.create.length} to create, ${p.update.length} to change, ${p.unchanged.length} unchanged**`, "");
  for (const k of p.create) lines.push(`- \`+\` create \`${k}\``);
  for (const u of p.update) lines.push(`- \`~\` update \`${u.key}\`: ${u.changes.map((c) => `\`${c}\``).join(", ")}`);
  if (!hasWork(p)) lines.push("_No work: this unit is left out of the apply._");
  return lines.join("\n");
}

export const resultName = (u: Unit): string => `${u.scope}__${u.unit}.json`;

/** The plan step: read ak's stdout (or a fixture plan), write the result file, summarize. */
export default async function run({ core }: Ctx): Promise<void> {
  const unit = JSON.parse(process.env.UNIT || "{}") as Unit;
  const outDir = process.env.OUT_DIR || "ak-plan";
  const fixtures = process.env.PLAN_FIXTURES_DIR || "";
  let stdout: string;
  let exitCode: number;
  if (fixtures) {
    stdout = readFileSync(join(fixtures, unit.scope, `${unit.unit}.plan.json`), "utf8");
    exitCode = 0;
    core.notice(`${unit.scope}/${unit.unit}: fixture plan from ${fixtures} (no Keeper call)`);
  } else {
    stdout = readFileSync(process.env.PLAN_FILE || "", "utf8");
    exitCode = Number(process.env.EXIT_CODE || "0");
  }
  const r = toResult(unit, stdout, exitCode);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, resultName(unit)), JSON.stringify(r, null, 2));
  await core.summary.addRaw(unitMarkdown(r) + "\n", true).write();
  core.setOutput("has_work", r.has_work ? "true" : "false");
  core.setOutput("applicable", r.applicable ? "true" : "false");
  if (!r.applicable) core.setFailed(`${unit.scope}/${unit.unit}: ${r.error}`);
}

/** The apply step: summarize what `ak admin config apply --yes` reports; fixtures → a simulated apply. */
export async function applyResult({ core }: Ctx): Promise<void> {
  const unit = JSON.parse(process.env.UNIT || "{}") as Unit;
  if (process.env.PLAN_FIXTURES_DIR) {
    await core.summary.addRaw(`### 🧪 simulated apply — ${unit.scope} · ${unit.unit} (fixtures: no Keeper call)\n`, true).write();
    return;
  }
  const exitCode = Number(process.env.EXIT_CODE || "1");
  const stdout = process.env.PLAN_FILE ? readFileSync(process.env.PLAN_FILE, "utf8") : "";
  const r = toResult(unit, stdout, exitCode);
  if (r.plan) await core.summary.addRaw(`## 🚀 applied\n\n${unitMarkdown(r)}\n`, true).write();
  else await core.summary.addRaw(`## 🚀 apply — ${unit.scope} · ${unit.unit}: ak exited ${exitCode}, output was not a plan\n`, true).write();
  if (exitCode !== 0) core.setFailed(`${unit.scope}/${unit.unit}: ak admin config apply exited ${exitCode}${r.error ? ` (${r.error})` : ""}`);
  else if (r.plan && !r.applicable) core.setFailed(`${unit.scope}/${unit.unit}: ${r.error}`);
}
