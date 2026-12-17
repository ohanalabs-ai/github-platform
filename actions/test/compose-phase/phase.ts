// 🐳 compose-phase / phase — runs ONE phase of the caller's docker-compose-tests.yaml, the way the old
// ohana-github docker-compose-devsecops-test-workflow did (`docker compose build <svc>` then
// `docker compose run --rm <svc>`), with the checkout bind-mounted via CURRENT_DIR so the service's
// reports land in the workspace where junit-report / coverage-report read them.
//
// Always publishes what it did (owner rule 2026-10-13): the commands, exit codes, duration and the tail of
// the output in the job summary, on every outcome. The compose project is torn down (`down -v`) in a finally.
// Fails the step when the build or the service exits non-zero — AFTER setting the outputs, so the
// `if: always()` report steps and the run summary still see them.
//
// env: COMPOSE_FILE, WORKING_DIRECTORY, PHASE, EXTRA_ENV (NON-SECRET KEY=VALUE lines), TAIL_LINES (default 150)
// outputs: build-exit-code, exit-code, duration, log-file
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseEnvLines } from "./plan.ts";

export interface Tail { push(chunk: string): void; lines(): string[] }

export function makeTail(max: number): Tail {
  let buf: string[] = [];
  let partial = "";
  return {
    push(chunk: string) {
      const parts = (partial + chunk).split("\n");
      partial = parts.pop() ?? "";
      buf.push(...parts);
      if (buf.length > max * 2) buf = buf.slice(-max);
    },
    lines() {
      const all = partial ? [...buf, partial] : buf;
      return all.slice(-max);
    },
  };
}

export function renderPhaseSummary(o: {
  phase: string; composeFile: string; build: number | null; run: number | null; seconds: number; tail: string[]; truncated: boolean; error?: string;
}): string {
  const icon = (c: number | null) => (c === null ? "⏭️ skipped" : c === 0 ? "✅ 0" : `❌ ${c}`);
  const ok = o.build === 0 && o.run === 0 && !o.error;
  const md = [
    `## 🐳 \`${o.phase}\` — ${ok ? "✅ success" : "❌ failure"}`,
    "",
    "| Step | Exit |",
    "|---|---|",
    `| \`docker compose -f ${o.composeFile} build ${o.phase}\` | ${icon(o.build)} |`,
    `| \`docker compose -f ${o.composeFile} run --rm ${o.phase}\` | ${icon(o.run)} |`,
    "",
    `Duration: **${o.seconds}s**`,
    "",
  ];
  if (o.error) md.push(`> ❌ ${o.error}`, "");
  if (o.tail.length) {
    md.push(`<details${ok ? "" : " open"}><summary>console output (last ${o.tail.length} lines${o.truncated ? ", truncated" : ""})</summary>`, "", "```text", ...o.tail, "```", "", "</details>", "");
  }
  return md.join("\n");
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default async function run({ core, exec }: { core: any; exec: any }): Promise<void> {
  const env = process.env;
  const phase = env.PHASE || "";
  const composeFile = env.COMPOSE_FILE || "docker-compose-tests.yaml";
  const workspace = env.GITHUB_WORKSPACE || process.cwd();
  const cwd = resolve(workspace, env.WORKING_DIRECTORY || ".");
  const tailLines = Number(env.TAIL_LINES || "150") || 150;
  const logDir = join(env.RUNNER_TEMP || "/tmp", "compose-phase");
  mkdirSync(logDir, { recursive: true });
  const logFile = join(logDir, `${phase}.log`);
  writeFileSync(logFile, "");
  const tail = makeTail(tailLines);
  const started = Date.now();
  let build: number | null = null;
  let runCode: number | null = null;
  let error = "";

  const composeEnv: Record<string, string> = {
    ...(env as Record<string, string>),
    ...parseEnvLines(env.EXTRA_ENV || ""),
    CURRENT_DIR: workspace,
    COMPOSE_ANSI: "never",
    COMPOSE_PROGRESS: "plain",
  };
  const sink = (data: Buffer) => { const s = data.toString(); appendFileSync(logFile, s); tail.push(s); };
  const compose = (args: string[]) => exec.exec("docker", ["compose", "-f", composeFile, ...args], {
    cwd, env: composeEnv, ignoreReturnCode: true, listeners: { stdout: sink, stderr: sink },
  });

  try {
    core.startGroup(`🐳 docker compose build ${phase}`);
    build = await compose(["build", phase]);
    core.endGroup();
    if (build === 0) {
      core.startGroup(`🐳 docker compose run --rm ${phase}`);
      runCode = await compose(["run", "--rm", phase]);
      core.endGroup();
    }
  } catch (err) {
    error = (err as Error).message;
  } finally {
    // tear the project down; a failure here never masks the phase result
    try { await exec.exec("docker", ["compose", "-f", composeFile, "down", "-v", "--remove-orphans"], { cwd, env: composeEnv, ignoreReturnCode: true, silent: true }); } catch { /* best effort */ }
    const seconds = Math.round((Date.now() - started) / 1000);
    core.setOutput("build-exit-code", String(build ?? ""));
    core.setOutput("exit-code", String(runCode ?? ""));
    core.setOutput("duration", String(seconds));
    core.setOutput("log-file", logFile);
    const all = tail.lines();
    await core.summary.addRaw(renderPhaseSummary({ phase, composeFile, build, run: runCode, seconds, tail: all, truncated: all.length >= tailLines, error }), true).write();
  }
  if (error) core.setFailed(error);
  else if (build !== 0) core.setFailed(`docker compose build ${phase} exited ${build}`);
  else if (runCode !== 0) core.setFailed(`docker compose run ${phase} exited ${runCode}`);
}
