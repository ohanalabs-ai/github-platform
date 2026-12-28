// 🧪 selftest helpers for sha-pinning-selftest-{open-source,enterprise}.yaml (INTEGRATE-269) — keep the YAML thin.
//
//   fixture(env FIXTURE_DIR?)  copy testdata/repo into a fresh one-commit git repo under RUNNER_TEMP (origin =
//                              github-platform, which gh-actions-lock reads) → outputs dir, sha
//   fixedProblems(wf, act, lockExists)  what is wrong with the fixture after `mode: fix` ([] = all good)
import { cpSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export function fixedProblems(wf: string, act: string, lockExists: boolean): string[] {
  const bad: string[] = [];
  if (!lockExists) bad.push("no .github/workflows/actions.lock");
  if (!/uses:\s*actions\/checkout@v4\.\d+\.\d+/.test(wf)) bad.push("actions/checkout@v4 not narrowed to an exact tag by the lockfile");
  if (/uses:\s*actions\/checkout@v4\s*$/m.test(wf)) bad.push("actions/checkout@v4 still floating");
  if (!/uses:\s*ohanalabs-ai\/github-platform\/\.github\/workflows\/vionix-cicd-setup\.yaml@[0-9a-f]{40}/.test(wf)) bad.push("reusable call not SHA-pinned");
  if (!/uses:\s*actions\/cache@[0-9a-f]{40}/.test(act)) bad.push("act/x/action.yaml actions/cache not SHA-pinned");
  return bad;
}

export function readFixed(dir: string): string[] {
  const wf = readFileSync(join(dir, ".github/workflows/fixture.yaml"), "utf8");
  const act = readFileSync(join(dir, "act/x/action.yaml"), "utf8");
  return fixedProblems(wf, act, existsSync(join(dir, ".github/workflows/actions.lock")));
}

export async function fixture({ core, exec }: { core: Any; exec: Any }): Promise<{ dir: string; sha: string }> {
  const src = join(import.meta.dirname ?? new URL(".", import.meta.url).pathname, "testdata", "repo");
  const dir = mkdtempSync(join(process.env.RUNNER_TEMP || "/tmp", "sha-pinning-fixture-"));
  cpSync(src, dir, { recursive: true });
  const git = async (...a: string[]) => {
    const r = await exec.getExecOutput("git", a, { cwd: dir, silent: true, ignoreReturnCode: true });
    if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  await git("init", "-q", "-b", "main");
  await git("remote", "add", "origin", "https://github.com/ohanalabs-ai/github-platform.git");
  await git("add", "-A");
  await git("-c", "user.name=sha-pinning-selftest", "-c", "user.email=selftest@invalid", "commit", "-qm", "fixture");
  const sha = await git("rev-parse", "HEAD");
  core.setOutput("dir", dir);
  core.setOutput("sha", sha);
  return { dir, sha };
}
