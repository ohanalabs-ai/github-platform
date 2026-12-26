// 🧮 The report, in the addons' shape (actions/gitops/group-report): per scope one table
//   | Unit | file | repositories | expected change (create · update · unchanged) | <mode> | run |
// then each unit's plan in a <details> block (every key to create with format, type, upstream / members; every
// change `field: current → desired`; missing secrets, errors, keys not in the document), and the sticky-comment
// marker `<!-- artifact-keeper-<scope> -->` in the footer.
// The `changes` action's step lives here too: drop the units whose plan creates and changes nothing, output the rest
// as the apply matrix, post / update the scope's sticky PR comment, write the run summary.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Ctx, Scope, Unit, UnitResult } from "./types.ts";

// ── values ───────────────────────────────────────────────────────────────────────────────────────────────────────

// Fields that carry credentials or their references: never printed, whatever their value looks like.
export const SENSITIVE_FIELDS = new Set(["upstream_url_credentials", "upstream_auth", "egress_proxy"]);

/** true when the value is (or holds) a `secret_ref` placeholder. */
export function holdsSecretRef(v: unknown): boolean {
  if (typeof v === "string") return /^secret_ref[:=]/.test(v) || /\$\{?secret_ref/.test(v);
  if (Array.isArray(v)) return v.some(holdsSecretRef);
  if (v && typeof v === "object") return Object.entries(v).some(([k, x]) => k === "secret_ref" || holdsSecretRef(x));
  return false;
}

const MASKED = "🔒 _(secret reference — not shown)_";

/** One value for the report, in backticks, truncated; secret references and sensitive fields masked. */
export function showValue(field: string, v: unknown, missing: string): string {
  if (v === undefined) return missing;
  if (SENSITIVE_FIELDS.has(field) || holdsSecretRef(v)) return MASKED;
  let s = typeof v === "string" ? v : JSON.stringify(v);
  if (s.length > 120) s = s.slice(0, 117) + "…";
  return "`" + s.replace(/`/g, "'").replace(/\r?\n/g, "\\n") + "`";
}

/** A table cell: no pipes or newlines. */
export const cell = (s: string): string => s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

// ── one unit ─────────────────────────────────────────────────────────────────────────────────────────────────────

const byKey = (repos: Record<string, unknown>[]) => new Map(repos.map((r) => [String(r.key), r]));

export function repositoriesCell(r: UnitResult): string {
  const counts = new Map<string, number>();
  for (const x of r.desired) counts.set(String(x.repo_type), (counts.get(String(x.repo_type)) ?? 0) + 1);
  const parts = [...counts].map(([t, n]) => `${n} ${t}`);
  return `${r.desired.length}${parts.length ? ` (${parts.join(" · ")})` : ""}`;
}

/** The expected-change cell: 🆕 n to create · ✏️ n to change · n unchanged | 📝 no change | ❌ not applicable. */
export function expectedChange(r: UnitResult): string {
  if (!r.plan) return `❌ ${r.error}`;
  if (!r.applicable) return `❌ not applicable: ${r.error}`;
  const p = r.plan;
  if (!r.has_work) return `📝 no change (${p.unchanged.length} unchanged)`;
  const parts: string[] = [];
  if (p.create.length) parts.push(`🆕 ${p.create.length} to create`);
  if (p.update.length) parts.push(`✏️ ${p.update.length} to change`);
  parts.push(`${p.unchanged.length} unchanged`);
  return parts.join(" · ");
}

/** The <mode> cell. */
export function modeCell(r: UnitResult, mode: string): string {
  if (!r.plan || !r.applicable) return "❌ failed";
  if (r.source === "fixtures") return r.has_work && mode === "apply" ? "🧪 simulated (fixtures) — applies after approval" : "🧪 simulated (fixtures)";
  if (mode === "apply") return r.has_work ? "🚀 applies after the Environment approval" : "⏭️ left out (no work)";
  return r.has_work ? "📋 planned — applies when this merges" : "📋 planned";
}

export function unitHeadline(r: UnitResult): string {
  return `**${r.unit.unit}** (\`${r.unit.file}\`) — ${expectedChange(r)}`;
}

function describeCreate(key: string, repo: Record<string, unknown> | undefined): string {
  if (!repo) return `- 🆕 \`${key}\``;
  const bits = [`${repo.format}`, `${repo.repo_type}`];
  if (repo.upstream_url) bits.push(`upstream ${showValue("upstream_url", repo.upstream_url, "")}`);
  if (Array.isArray(repo.members) && repo.members.length)
    bits.push(`members ${repo.members.map((m: { key?: unknown; priority?: unknown }) => `\`${m?.key}\`${m?.priority !== undefined ? ` (${m.priority})` : ""}`).join(", ")}`);
  return `- 🆕 \`${key}\` — ${bits.join(" · ")}`;
}

/** The unit's plan, every key and change, for the <details> block and the plan job's summary. */
export function unitDetails(r: UnitResult): string {
  if (!r.plan) return `❌ ${r.error}`;
  const p = r.plan;
  const desired = byKey(r.desired);
  const lines: string[] = [];
  if (!r.applicable) lines.push(`❌ **not applicable**: ${r.error}`, "");
  if (p.create.length) {
    lines.push("**🆕 to create**", "");
    for (const k of p.create) lines.push(describeCreate(k, desired.get(k)));
    lines.push("");
  }
  if (p.update.length) {
    lines.push(`**✏️ to change** (\`field\`: current → desired${r.current ? "" : "; current values were not exported"})`, "");
    for (const u of p.update) {
      lines.push(`- ✏️ \`${u.key}\``);
      const want = desired.get(u.key) ?? {};
      const have = r.current?.[u.key];
      for (const f of u.changes) {
        if (!r.current) lines.push(`  - \`${f}\``);
        else lines.push(`  - \`${f}\`: ${have ? showValue(f, have[f], "_(unset)_") : "_(not exported)_"} → ${showValue(f, want[f], "_(default)_")}`);
      }
    }
    lines.push("");
  }
  if (!p.create.length && !p.update.length) lines.push("_No work: this unit is left out of the apply._", "");
  if (p.unchanged.length) lines.push(`**📝 unchanged** (${p.unchanged.length}): ${p.unchanged.map((k) => `\`${k}\``).join(", ")}`, "");
  if (p.missing_secrets.length) lines.push(`**🔑 missing secrets**: ${p.missing_secrets.map((k) => `\`${k}\``).join(", ")}`, "");
  if (p.errors.length) lines.push("**❌ errors**", "", ...p.errors.map((e) => `- ${e}`), "");
  if (p.not_in_document.length) {
    const shown = p.not_in_document.slice(0, 40).map((k) => `\`${k}\``).join(", ");
    const more = p.not_in_document.length > 40 ? ` … and ${p.not_in_document.length - 40} more` : "";
    lines.push(`**not in this document** (${p.not_in_document.length}; other units' or unmanaged repositories — an import never deletes): ${shown}${more}`, "");
  }
  return lines.join("\n").trimEnd();
}

// ── one scope ────────────────────────────────────────────────────────────────────────────────────────────────────

export interface Aggregate { work: Unit[]; noop: Unit[]; failed: UnitResult[]; results: UnitResult[] }

export function aggregate(results: UnitResult[], scope: Scope): Aggregate {
  const mine = results.filter((r) => r.unit.scope === scope).sort((a, b) => a.unit.unit.localeCompare(b.unit.unit));
  return {
    results: mine,
    failed: mine.filter((r) => !r.applicable),
    work: mine.filter((r) => r.applicable && r.has_work).map((r) => r.unit),
    noop: mine.filter((r) => r.applicable && !r.has_work).map((r) => r.unit),
  };
}

export const marker = (scope: Scope): string => `<!-- artifact-keeper-${scope} -->`;

export function comment(scope: Scope, a: Aggregate, mode: string, runUrl: string): string {
  const n = a.results.length;
  const lines = [`## 📦 Artifact Keeper ${mode}: \`${scope}\` — ${n} unit(s)`, ""];
  if (!n) lines.push(`_No ${scope} unit changed._`, "");
  else {
    lines.push(`**${a.work.length} with work** (the apply matrix) · ${a.noop.length} with no change (left out) · ${a.failed.length} failed`, "");
    lines.push(`| Unit | file | repositories | **expected change** (create · update · unchanged) | ${mode} | run |`, "|---|---|---|---|---|---|");
    for (const r of a.results)
      lines.push(`| \`${r.unit.unit}\` | \`${r.unit.file}\` | ${repositoriesCell(r)} | ${cell(expectedChange(r))} | ${cell(modeCell(r, mode))} | [run](${runUrl}) |`);
    lines.push("");
    for (const r of a.results)
      lines.push(`<details><summary>📦 <code>${r.unit.unit}</code> — plan</summary>`, "", unitDetails(r), "", "</details>", "");
  }
  lines.push(
    `<sub>expected change = <code>ak admin config plan</code> of the unit's document against Keeper; an import never deletes or renames (the ops dispatch does) · header <code>artifact-keeper-${scope}</code> · <a href="https://github.com/ohanalabs-ai/github-platform/tree/main/products/devsecops-artifactkeeper">devsecops-artifactkeeper</a></sub>`,
    "",
    marker(scope),
  );
  return lines.join("\n");
}

/** Every <scope>__<unit>.json under dir (the downloaded plan artifacts). */
export function readResults(dir: string): UnitResult[] {
  if (!existsSync(dir)) return [];
  const out: UnitResult[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, n.name);
      if (n.isDirectory()) walk(p);
      else if (/^(internal|customers)__.+\.json$/.test(n.name)) out.push(JSON.parse(readFileSync(p, "utf8")));
    }
  };
  walk(dir);
  return out;
}

async function prNumber({ github, context }: Ctx): Promise<number | null> {
  if (context.payload.pull_request?.number) return context.payload.pull_request.number;
  if (context.eventName !== "push") return null;
  const branch = String(context.ref).replace(/^refs\/heads\//, "");
  if (branch === context.payload.repository?.default_branch) return null;
  const { owner, repo } = context.repo;
  const prs = await github.rest.pulls.list({ owner, repo, head: `${owner}:${branch}`, state: "open", per_page: 1 });
  return prs.data[0]?.number ?? null;
}

async function sticky(ctx: Ctx, n: number, scope: Scope, body: string): Promise<void> {
  const { github, context } = ctx;
  const { owner, repo } = context.repo;
  const all = await github.paginate(github.rest.issues.listComments, { owner, repo, issue_number: n, per_page: 100 });
  const mine = all.find((c: { body?: string }) => c.body?.includes(marker(scope)));
  if (mine) await github.rest.issues.updateComment({ owner, repo, comment_id: mine.id, body });
  else await github.rest.issues.createComment({ owner, repo, issue_number: n, body });
}

/** The `changes` action's step. */
export default async function run(ctx: Ctx): Promise<void> {
  const { core, context } = ctx;
  const scope = process.env.SCOPE as Scope;
  if (scope !== "internal" && scope !== "customers") return core.setFailed(`scope must be internal or customers (got ${JSON.stringify(process.env.SCOPE)})`);
  const mode = process.env.MODE || "plan";
  const runUrl = process.env.RUN_URL || `${context.serverUrl}/${context.repo.owner}/${context.repo.repo}/actions/runs/${context.runId}`;
  const a = aggregate(readResults(process.env.RESULTS_DIR || "ak-plans"), scope);
  const body = comment(scope, a, mode, runUrl);
  await core.summary.addRaw(body + "\n", true).write();
  if (a.results.length && process.env.COMMENT === "true") {
    try {
      const n = await prNumber(ctx);
      if (n) await sticky(ctx, n, scope, body);
      else core.info("no open PR for this run: the summary is the record");
    } catch (e) {
      core.warning(`could not post the PR comment: ${(e as Error).message}`);
    }
  }
  core.setOutput("matrix", JSON.stringify(a.work));
  core.setOutput("count", a.work.length);
  core.setOutput("has-work", a.work.length ? "true" : "false");
  if (a.failed.length) core.setFailed(`${a.failed.length} ${scope} unit(s) cannot be applied: ${a.failed.map((r) => `${r.unit.unit} (${r.error})`).join("; ")}`);
}
