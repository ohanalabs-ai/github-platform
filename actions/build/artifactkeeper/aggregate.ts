// 🧮 One scope's unit plans → the units that have work (the apply matrix), and one sticky PR comment for the scope.
// A unit whose plan creates and changes nothing is dropped here, so the apply matrix holds only real work.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { unitMarkdown, type UnitResult } from "./plan.ts";
import type { Ctx, Scope, Unit } from "./types.ts";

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

export const marker = (scope: Scope): string => `<!-- artifact-keeper:${scope} -->`;

export function comment(scope: Scope, a: Aggregate, mode: string, runUrl: string): string {
  const verb = mode === "apply" ? "will be applied after the Environment approval" : "will be applied when this merges";
  const lines = [
    marker(scope),
    `## 📦 Artifact Keeper — ${scope}`,
    "",
    `**${a.work.length} unit(s) with work** (${verb}), ${a.noop.length} with no work (left out), ${a.failed.length} failed.`,
    "",
  ];
  for (const r of a.results) lines.push(unitMarkdown(r), "");
  lines.push(`[run](${runUrl})`);
  return lines.join("\n");
}

export function readResults(dir: string): UnitResult[] {
  if (!existsSync(dir)) return [];
  const out: UnitResult[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, n.name);
      if (n.isDirectory()) walk(p);
      else if (n.name.endsWith(".json")) out.push(JSON.parse(readFileSync(p, "utf8")));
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
  const mine = all.find((c: { body?: string }) => c.body?.startsWith(marker(scope)));
  if (mine) await github.rest.issues.updateComment({ owner, repo, comment_id: mine.id, body });
  else await github.rest.issues.createComment({ owner, repo, issue_number: n, body });
}

export default async function run(ctx: Ctx): Promise<void> {
  const { core, context } = ctx;
  const scope = (process.env.SCOPE || "internal") as Scope;
  const mode = process.env.MODE || "plan";
  const runUrl = `${context.serverUrl}/${context.repo.owner}/${context.repo.repo}/actions/runs/${context.runId}`;
  const a = aggregate(readResults(process.env.RESULTS_DIR || "ak-plans"), scope);
  const body = comment(scope, a, mode, runUrl);
  await core.summary.addRaw(body.replace(marker(scope), "") + "\n", true).write();
  if (a.results.length && process.env.COMMENT !== "false") {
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
  core.setOutput("has_work", a.work.length ? "true" : "false");
  if (a.failed.length) core.setFailed(`${a.failed.length} ${scope} unit(s) cannot be applied: ${a.failed.map((r) => `${r.unit.unit} (${r.error})`).join("; ")}`);
}
