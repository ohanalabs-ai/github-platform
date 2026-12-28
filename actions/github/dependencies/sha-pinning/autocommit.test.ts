import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import run, { BOT_EMAIL, botEnv, COMMIT_MESSAGE, commitFiles, pushArgs, pushEnv, unavailableReason, validRef } from "./autocommit.ts";

const TOKEN = "ghs_writetokenvalue123";

test("push auth goes through env only (GIT_CONFIG_*), never argv", () => {
  const e = pushEnv(TOKEN);
  assert.equal(e.GIT_CONFIG_COUNT, "1");
  assert.equal(e.GIT_CONFIG_KEY_0, "http.https://github.com/.extraheader");
  assert.equal(e.GIT_CONFIG_VALUE_0, `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`);
  const a = pushArgs("feat/x");
  assert.deepEqual(a, ["push", "origin", "HEAD:refs/heads/feat/x"]);
  assert.ok(!a.join(" ").includes(TOKEN) && !a.includes("--force") && !a.includes("-f"));
});

test("bot identity + message", () => {
  assert.equal(botEnv().GIT_AUTHOR_NAME, "github-actions[bot]");
  assert.equal(botEnv().GIT_COMMITTER_EMAIL, BOT_EMAIL);
  assert.equal(BOT_EMAIL, "41898282+github-actions[bot]@users.noreply.github.com");
  assert.equal(COMMIT_MESSAGE, "📌 pin GitHub Actions + update actions.lock (github-pr-sha-pinning)");
});

test("validRef / commitFiles fences", () => {
  for (const r of ["main", "feat/INTEGRATE-269-x", "a.b_c"]) assert.ok(validRef(r), r);
  for (const r of ["", "-f", "a..b", "a b", "/a", "a/", "x.lock", "a//b", "a;b"]) assert.ok(!validRef(r), r);
  assert.deepEqual(commitFiles(".github/workflows/a.yaml,.github/workflows/actions.lock,act/x/action.yml,README.md,../x/action.yaml,-x,/etc/action.yaml"),
    [".github/workflows/a.yaml", ".github/workflows/actions.lock", "act/x/action.yml"]);
});

test("unavailableReason names the missing piece", () => {
  assert.match(unavailableReason({ join: "failure" }), /tailnet/);
  assert.match(unavailableReason({ join: "success", vault: "failure" }), /Vault/);
  assert.match(unavailableReason({ vault: "success", app: "failure" }), /App token/);
  assert.match(unavailableReason({ vault: "success", app: "success" }), /no App write token/);
  assert.equal(unavailableReason({ vault: "success", app: "success", token: "t" }), "");
});

function harness(cwd: string) {
  const out: Record<string, string> = {};
  const failed: string[] = [];
  const argv: string[][] = [];
  let summary = "";
  const exec = { getExecOutput: async (cmd: string, args: string[], o: { env?: Record<string, string> }) => {
    argv.push([cmd, ...args]);
    const r = spawnSync(cmd, args, { cwd, encoding: "utf8", env: o.env });
    return { exitCode: r.status ?? 1, stdout: r.stdout || "", stderr: r.stderr || "" };
  } };
  const core = { setSecret: () => {}, setOutput: (k: string, v: string) => { out[k] = v; }, setFailed: (m: string) => { failed.push(m); },
    summary: { addRaw: (t: string) => ({ write: async () => { summary += t; } }) } };
  return { ctx: { core, exec, github: {}, context: {} }, out, failed, argv, get summary() { return summary; } };
}

function repo(): { dir: string; remote: string } {
  const remote = mkdtempSync(join(tmpdir(), "remote-"));
  spawnSync("git", ["init", "-q", "--bare", "-b", "main"], { cwd: remote });
  const dir = mkdtempSync(join(tmpdir(), "work-"));
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  mkdirSync(join(dir, ".github/workflows"), { recursive: true });
  writeFileSync(join(dir, ".github/workflows/a.yaml"), "a\n");
  spawnSync("git", ["add", "-A"], { cwd: dir });
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], { cwd: dir });
  spawnSync("git", ["remote", "add", "origin", remote], { cwd: dir });
  spawnSync("git", ["push", "-q", "origin", "HEAD:refs/heads/feat/x"], { cwd: dir });
  return { dir, remote };
}
const cwdRun = async (dir: string, env: Record<string, string>) => {
  const prev = process.cwd();
  process.chdir(dir);
  for (const k of ["STEP", "EXPECTED_SHA", "HEAD_REF", "CHANGED_FILES", "APP_TOKEN", "JOIN_OUTCOME", "VAULT_OUTCOME", "APP_OUTCOME"]) delete process.env[k];
  Object.assign(process.env, env);
  const h = harness(dir);
  try { await run(h.ctx); } finally { process.chdir(prev); }
  return h;
};

test("guard: stops when the branch moved", async () => {
  const { dir } = repo();
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).stdout.trim();
  assert.equal((await cwdRun(dir, { STEP: "guard", EXPECTED_SHA: head, HEAD_REF: "feat/x" })).failed.length, 0);
  const h = await cwdRun(dir, { STEP: "guard", EXPECTED_SHA: "0".repeat(40), HEAD_REF: "feat/x" });
  assert.match(h.failed[0], /branch moved/);
  assert.match(h.summary, /branch moved/);
});

test("push: no token → nothing pushed, job fails with the reason", async () => {
  const { dir } = repo();
  writeFileSync(join(dir, ".github/workflows/a.yaml"), "b\n");
  const h = await cwdRun(dir, { STEP: "push", HEAD_REF: "feat/x", CHANGED_FILES: ".github/workflows/a.yaml", VAULT_OUTCOME: "failure" });
  assert.match(h.failed[0], /^auto-commit unavailable: .*Vault/);
  assert.match(h.summary, /auto-commit unavailable/);
  assert.ok(!h.argv.some((a) => a.includes("push") || a.includes("commit")));
});

test("push: commits only the listed files as the bot and pushes without force; token never on argv", async () => {
  const { dir, remote } = repo();
  writeFileSync(join(dir, ".github/workflows/a.yaml"), "pinned\n");
  writeFileSync(join(dir, ".github/workflows/actions.lock"), "lock\n");
  writeFileSync(join(dir, "junk.txt"), "x\n");
  const h = await cwdRun(dir, { STEP: "push", HEAD_REF: "feat/x", APP_TOKEN: TOKEN, VAULT_OUTCOME: "success", APP_OUTCOME: "success", JOIN_OUTCOME: "success",
    CHANGED_FILES: ".github/workflows/a.yaml,.github/workflows/actions.lock,junk.txt" });
  assert.deepEqual(h.failed, []);
  assert.ok(h.out.commit);
  for (const a of h.argv) assert.ok(!a.join(" ").includes(TOKEN) && !a.join(" ").includes(Buffer.from(`x-access-token:${TOKEN}`).toString("base64")));
  const log = spawnSync("git", ["log", "-1", "--format=%an <%ae>|%cn|%s", "refs/heads/feat/x"], { cwd: remote, encoding: "utf8" }).stdout.trim();
  assert.equal(log, `github-actions[bot] <${BOT_EMAIL}>|github-actions[bot]|${COMMIT_MESSAGE}`);
  const files = spawnSync("git", ["show", "--name-only", "--format=", "refs/heads/feat/x"], { cwd: remote, encoding: "utf8" }).stdout.trim().split("\n").sort();
  assert.deepEqual(files, [".github/workflows/a.yaml", ".github/workflows/actions.lock"]);
});
