// 🩹 autocommit — the write side of sha-pinning (INTEGRATE-269), kept apart from the tools on purpose: the tools run with a
// READ token and PUBLISH a patch; whoever holds a write token applies and pushes it here.
//
//   default run (env STEP)
//     guard   the checked-out HEAD must still be the PR head the verify job saw (EXPECTED_SHA), else stop
//     reset   put the files the fix run changed (CHANGED_FILES) back to HEAD, so the patch applies to a clean tree
//     locate  find the patch (*.diff / *.patch), and for a self-test the base bundle + base SHA, in DOWNLOAD_DIR
//   runCommit — the composite actions/github/dependencies/sha-pinning/commit:
//     refuse a moved HEAD (EXPECTED_SHA) and an unusual BRANCH; `git apply --index --binary PATCH` (only workflow /
//     action / actions.lock paths); commit as github-actions[bot]; push `HEAD:refs/heads/<branch>` (no force) to
//     REMOTE_URL. https remotes authenticate with WRITE_TOKEN through git's GIT_CONFIG_COUNT/KEY/VALUE env (an
//     http.extraheader) — never argv, never a file. file:// remotes (tests) get no auth at all.
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
export interface Ctx { core: Any; github: Any; context: Any; exec: Any }

export const BOT_NAME = "github-actions[bot]";
export const BOT_EMAIL = "41898282+github-actions[bot]@users.noreply.github.com";
export const COMMIT_MESSAGE = "📌 pin GitHub Actions + update actions.lock (github-pr-sha-pinning)";

// A branch name we are willing to push to (git check-ref-format subset; no option-looking names).
export function validRef(ref: string): boolean {
  return /^[A-Za-z0-9._/-]+$/.test(ref) && !ref.startsWith("-") && !ref.startsWith("/") && !ref.endsWith("/")
    && !ref.includes("..") && !ref.includes("//") && !ref.endsWith(".lock") && !ref.endsWith(".");
}
export const validSha = (s: string): boolean => /^[0-9a-f]{40}$/.test(s);

export const pushArgs = (remote: string, ref: string): string[] => ["push", remote, `HEAD:refs/heads/${ref}`];

export interface Remote { url: string; kind: "https" | "file" }
// https://host/owner/repo (no userinfo, no query) or file:///abs/path. Anything else is refused.
export function parseRemote(raw: string): Remote {
  const s = (raw || "").trim();
  let u: URL;
  try { u = new URL(s); } catch { throw new Error(`remote-url '${s}' is not a URL`); }
  if (u.username || u.password) throw new Error("remote-url must not carry credentials (the token goes through env)");
  if (u.protocol === "file:") return { url: s, kind: "file" };
  if (u.protocol !== "https:") throw new Error(`remote-url must be https:// (or file:// for tests), got ${u.protocol}`);
  if (u.search || u.hash) throw new Error("remote-url must not have a query or fragment");
  return { url: s, kind: "https" };
}

// The auth for ONE git process, via env: http.<origin>/.extraheader = AUTHORIZATION: basic b64(x-access-token:T).
// For github.com that is exactly `http.https://github.com/.extraheader`. file:// → no auth.
export function pushEnv(remote: Remote, token: string): Record<string, string> {
  if (remote.kind === "file") return {};
  if (!token) throw new Error("token is required for an https remote");
  const origin = new URL(remote.url).origin;
  const b64 = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
  return { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `http.${origin}/.extraheader`, GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${b64}` };
}

export const botEnv = (): Record<string, string> => ({
  GIT_AUTHOR_NAME: BOT_NAME, GIT_AUTHOR_EMAIL: BOT_EMAIL, GIT_COMMITTER_NAME: BOT_NAME, GIT_COMMITTER_EMAIL: BOT_EMAIL,
});

// The only paths a sha-pinning patch may touch.
export const allowedPath = (p: string): boolean => !p.startsWith("-") && !p.startsWith("/") && !p.split("/").includes("..")
  && (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(p) || /(^|\/)action\.ya?ml$/.test(p) || p === ".github/workflows/actions.lock");
export function commitFiles(list: string): string[] {
  return (list || "").split(",").map((s) => s.trim()).filter(Boolean).filter(allowedPath);
}

// `git apply --numstat` lines: "<added>\t<deleted>\t<path>" ("-\t-\t" for binary). Renames (" => ", "{a => b}") refused.
export function patchPaths(numstat: string): string[] {
  return numstat.split("\n").map((l) => l.split("\t")).filter((c) => c.length >= 3).map((c) => c.slice(2).join("\t"));
}
export function badPatchPaths(paths: string[]): string[] {
  return paths.filter((p) => p.includes(" => ") || p.includes("{") || !allowedPath(p));
}

// First file (depth-first, sorted) under `dir` whose name matches.
export function findFile(dir: string, match: (name: string) => boolean): string {
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop() as string;
    let names: string[] = [];
    try { names = readdirSync(d).sort(); } catch { continue; }
    for (const n of names) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) stack.push(p);
      else if (match(n)) return p;
    }
  }
  return "";
}

export function renderSummary(title: string, rows: [string, string][]): string {
  return [`## 🩹 sha-pinning commit — ${title}`, "", "| | |", "|---|---|", ...rows.map(([k, v]) => `| ${k} | ${v} |`), ""].join("\n");
}

const gitIn = (exec: Any, cwd: string) => (args: string[], extra: Record<string, string> = {}) =>
  exec.getExecOutput("git", args, { cwd, ignoreReturnCode: true, silent: false, env: { ...process.env, ...extra } });

// ── guard / reset / locate ─────────────────────────────────────────────────────────────────────────────────────
export default async function run({ core, exec }: Ctx): Promise<string> {
  const env = process.env;
  const step = (env.STEP || "").trim();
  const cwd = resolve(env.GITHUB_WORKSPACE || process.cwd(), env.WORKING_DIRECTORY || ".");
  const git = gitIn(exec, cwd);
  const rows: [string, string][] = [];
  let title = "";
  let fail = "";
  try {
    if (step === "guard") {
      const head = (await git(["rev-parse", "HEAD"])).stdout.trim();
      const expected = (env.EXPECTED_SHA || "").trim();
      rows.push(["branch", `\`${env.HEAD_REF || "?"}\``], ["checked-out HEAD", `\`${head || "?"}\``], ["PR head (event)", `\`${expected || "?"}\``]);
      if (!head || head !== expected) { title = "⏹️ branch moved — stopped"; fail = `the branch moved (HEAD ${head} != pull_request.head.sha ${expected}); a newer run verifies the newer commit`; }
      else title = "✅ HEAD is the PR head";
      return title;
    }
    if (step === "reset") {
      const files = commitFiles(env.CHANGED_FILES || "");
      for (const f of files) {
        if ((await git(["cat-file", "-e", `HEAD:${f}`])).exitCode === 0) await git(["checkout", "HEAD", "--", f]);
        else { try { unlinkSync(join(cwd, f)); } catch { /* gone */ } }
      }
      title = `✅ tree reset to HEAD (${files.length} file(s))`;
      rows.push(["files", files.map((f) => `\`${f}\``).join("<br>") || "—"]);
      return title;
    }
    if (step === "locate") {
      const dir = env.DOWNLOAD_DIR || "";
      const patch = findFile(dir, (n) => /\.(diff|patch)$/.test(n));
      if (!patch) throw new Error(`no *.diff / *.patch in the downloaded artifact (${dir})`);
      const bundle = findFile(dir, (n) => n === "base.bundle");
      const shaFile = findFile(dir, (n) => n === "base.sha");
      const baseSha = shaFile ? readFileSync(shaFile, "utf8").trim() : "";
      if (shaFile && !validSha(baseSha)) throw new Error("base.sha is not a 40-hex SHA");
      core.setOutput("patch", patch);
      core.setOutput("bundle", bundle);
      core.setOutput("base-sha", baseSha);
      title = "✅ patch located";
      rows.push(["patch", `\`${patch}\``], ["bundle", bundle ? `\`${bundle}\`` : "—"], ["base", baseSha ? `\`${baseSha}\`` : "—"]);
      return title;
    }
    throw new Error(`unknown STEP '${step}'`);
  } catch (err) {
    title = "❌ failed";
    fail = (err as Error).message;
    rows.push(["error", fail]);
    return title;
  } finally {
    await core.summary.addRaw(renderSummary(`${step}: ${title}`, rows), true).write();
    if (fail) core.setFailed(fail);
  }
}

// ── the commit composite ───────────────────────────────────────────────────────────────────────────────────────
// env: PATCH, BRANCH, EXPECTED_SHA, WORKING_DIRECTORY, COMMIT_MESSAGE, REMOTE_URL, WRITE_TOKEN
export async function runCommit({ core, exec }: Ctx): Promise<string> {
  const env = process.env;
  const token = env.WRITE_TOKEN || "";
  delete process.env.WRITE_TOKEN;
  if (token) { core.setSecret(token); core.setSecret(Buffer.from(`x-access-token:${token}`, "utf8").toString("base64")); }
  const cwd = resolve(env.GITHUB_WORKSPACE || process.cwd(), env.WORKING_DIRECTORY || ".");
  const git = gitIn(exec, cwd);
  const branch = (env.BRANCH || "").trim();
  const expected = (env.EXPECTED_SHA || "").trim();
  const patch = (env.PATCH || "").trim();
  const message = (env.COMMIT_MESSAGE || "").trim() || COMMIT_MESSAGE;
  const rows: [string, string][] = [["branch", branch ? `\`${branch}\`` : "—"], ["remote", `\`${env.REMOTE_URL || "?"}\``]];
  let title = "";
  let fail = "";
  try {
    const remote = parseRemote(env.REMOTE_URL || "");
    if (!validRef(branch)) throw new Error(`refusing to push to an unusual branch name '${branch}'`);
    if (!validSha(expected)) throw new Error("expected-sha must be a 40-hex commit SHA");
    if (remote.kind === "https" && !token) throw new Error("token is required for an https remote");
    const head = (await git(["rev-parse", "HEAD"])).stdout.trim();
    rows.push(["checked-out HEAD", `\`${head || "?"}\``], ["expected", `\`${expected}\``]);
    if (head !== expected) throw new Error(`HEAD moved (checked out ${head || "?"}, expected ${expected}) — refusing to commit`);
    if (!patch || !existsSync(patch)) throw new Error(`patch '${patch}' not found`);
    if (!readFileSync(patch, "utf8").trim()) { title = "⏭️ empty patch — nothing to commit"; core.setOutput("commit", ""); return title; }
    const ns = await git(["apply", "--numstat", patch]);
    if (ns.exitCode !== 0) throw new Error(`the patch does not parse: ${ns.stderr.trim()}`);
    const paths = patchPaths(ns.stdout);
    const bad = badPatchPaths(paths);
    if (bad.length) throw new Error(`the patch touches paths sha-pinning never writes: ${bad.join(", ")}`);
    rows.push(["files", paths.map((p) => `\`${p}\``).join("<br>")]);
    let r = await git(["apply", "--index", "--binary", patch]);
    if (r.exitCode !== 0) throw new Error(`git apply failed: ${r.stderr.trim()}`);
    r = await git(["commit", "-m", message], botEnv());
    if (r.exitCode !== 0) throw new Error(`git commit failed: ${(r.stderr || r.stdout).trim()}`);
    const sha = (await git(["rev-parse", "HEAD"])).stdout.trim();
    r = await git(pushArgs(remote.url, branch), pushEnv(remote, token));
    if (r.exitCode !== 0) throw new Error(`git push failed (no force; the branch may have moved): ${r.stderr.trim()}`);
    rows.push(["commit", `\`${sha}\` — ${message}`]);
    core.setOutput("commit", sha);
    title = "✅ pushed";
    return title;
  } catch (err) {
    title = "❌ refused / failed";
    fail = (err as Error).message;
    rows.push(["error", fail]);
    core.setOutput("commit", "");
    return title;
  } finally {
    await core.summary.addRaw(renderSummary(title, rows), true).write();
    if (fail) core.setFailed(fail);
  }
}
