import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import run, {
  badPatchPaths, BOT_EMAIL, botEnv, COMMIT_MESSAGE, commitFiles, findFile, parseRemote, patchPaths, pushArgs, pushEnv, runCommit,
  validRef, validSha,
} from "./autocommit.ts";

const TOKEN = "ghs_writetokenvalue123";
const B64 = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");

test("https push auth goes through env only (GIT_CONFIG_*), never argv; file:// gets no auth", () => {
  const gh = parseRemote("https://github.com/o/r");
  const e = pushEnv(gh, TOKEN);
  assert.deepEqual(e, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader", GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${B64}` });
  assert.equal(pushEnv(parseRemote("https://ghe.example.com/o/r"), TOKEN).GIT_CONFIG_KEY_0, "http.https://ghe.example.com/.extraheader");
  assert.deepEqual(pushEnv(parseRemote("file:///tmp/bare.git"), TOKEN), {});
  assert.throws(() => pushEnv(gh, ""), /token is required/);
  const a = pushArgs(gh.url, "feat/x");
  assert.deepEqual(a, ["push", "https://github.com/o/r", "HEAD:refs/heads/feat/x"]);
  assert.ok(!a.join(" ").includes(TOKEN) && !a.includes("--force") && !a.includes("-f"));
});

test("parseRemote refuses credentials, plain http, ssh, queries", () => {
  for (const u of ["https://x:y@github.com/o/r", "https://tok@github.com/o/r", "http://github.com/o/r", "git@github.com:o/r.git", "ssh://github.com/o/r", "https://github.com/o/r?x=1", ""]) {
    assert.throws(() => parseRemote(u), undefined, u);
  }
  assert.equal(parseRemote("file:///tmp/x").kind, "file");
});

test("bot identity + message", () => {
  assert.equal(botEnv().GIT_AUTHOR_NAME, "github-actions[bot]");
  assert.equal(botEnv().GIT_COMMITTER_EMAIL, BOT_EMAIL);
  assert.equal(BOT_EMAIL, "41898282+github-actions[bot]@users.noreply.github.com");
  assert.equal(COMMIT_MESSAGE, "📌 pin GitHub Actions + update actions.lock (github-pr-sha-pinning)");
});

test("validRef / validSha / commitFiles / patch path fences", () => {
  for (const r of ["main", "feat/INTEGRATE-269-x", "a.b_c", "selftest/sha-pinning/123"]) assert.ok(validRef(r), r);
  for (const r of ["", "-f", "a..b", "a b", "/a", "a/", "x.lock", "a//b", "a;b", "refs/heads/$(x)"]) assert.ok(!validRef(r), r);
  assert.ok(validSha("a".repeat(40)) && !validSha("abc") && !validSha("A".repeat(40)));
  assert.deepEqual(commitFiles(".github/workflows/a.yaml,.github/workflows/actions.lock,act/x/action.yml,README.md,../x/action.yaml,-x,/etc/action.yaml"),
    [".github/workflows/a.yaml", ".github/workflows/actions.lock", "act/x/action.yml"]);
  assert.deepEqual(patchPaths("1\t1\t.github/workflows/a.yaml\n-\t-\t.github/workflows/actions.lock\n"), [".github/workflows/a.yaml", ".github/workflows/actions.lock"]);
  assert.deepEqual(badPatchPaths([".github/workflows/a.yaml", "src/x.ts", "a/{b => c}/action.yaml", ".github/workflows/x.yaml => y.yaml"]),
    ["src/x.ts", "a/{b => c}/action.yaml", ".github/workflows/x.yaml => y.yaml"]);
});

test("findFile finds the patch / bundle in a nested download dir", () => {
  const d = mkdtempSync(join(tmpdir(), "dl-"));
  mkdirSync(join(d, "sha-pinning-patch"), { recursive: true });
  writeFileSync(join(d, "sha-pinning-patch", "sha-pinning-fix.diff"), "x");
  writeFileSync(join(d, "base.bundle"), "b");
  assert.equal(findFile(d, (n) => n.endsWith(".diff")), join(d, "sha-pinning-patch", "sha-pinning-fix.diff"));
  assert.equal(findFile(d, (n) => n === "base.bundle"), join(d, "base.bundle"));
  assert.equal(findFile(d, (n) => n === "none"), "");
  assert.equal(findFile(join(d, "missing"), () => true), "");
});

// ── integration: real git, a file:// bare remote ──────────────────────────────────────────────────────────────
function harness() {
  const out: Record<string, string> = {};
  const failed: string[] = [];
  const argv: string[][] = [];
  const envs: Record<string, string>[] = [];
  let summary = "";
  const exec = { getExecOutput: async (cmd: string, args: string[], o: { cwd: string; env?: Record<string, string> }) => {
    argv.push([cmd, ...args]);
    envs.push(o.env || {});
    if (args[0] === "push" && String(args[1]).startsWith("https://")) return { exitCode: 0, stdout: "", stderr: "" }; // no network in tests
    const r = spawnSync(cmd, args, { cwd: o.cwd, encoding: "utf8", env: o.env });
    return { exitCode: r.status ?? 1, stdout: r.stdout || "", stderr: r.stderr || "" };
  } };
  const core = { setSecret: () => {}, setOutput: (k: string, v: string) => { out[k] = v; }, setFailed: (m: string) => { failed.push(m); },
    summary: { addRaw: (t: string) => ({ write: async () => { summary += t; } }) } };
  return { ctx: { core, exec, github: {}, context: {} }, out, failed, argv, envs, get summary() { return summary; } };
}
const g = (cwd: string, ...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8" });

function fixture(): { dir: string; bare: string; base: string; patch: string } {
  const bare = mkdtempSync(join(tmpdir(), "bare-"));
  spawnSync("git", ["init", "-q", "--bare", "-b", "main"], { cwd: bare });
  const dir = mkdtempSync(join(tmpdir(), "work-"));
  g(dir, "init", "-q", "-b", "main");
  mkdirSync(join(dir, ".github/workflows"), { recursive: true });
  writeFileSync(join(dir, ".github/workflows/a.yaml"), "steps:\n  - uses: actions/checkout@v4\n");
  g(dir, "add", "-A");
  g(dir, "commit", "-qm", "init");
  g(dir, "push", "-q", `file://${bare}`, "HEAD:refs/heads/feat/x");
  const base = g(dir, "rev-parse", "HEAD").stdout.trim();
  // the patch the sha-pinning composite would publish: a rewrite + a NEW actions.lock
  writeFileSync(join(dir, ".github/workflows/a.yaml"), "steps:\n  - uses: actions/checkout@v4.3.1\n");
  writeFileSync(join(dir, ".github/workflows/actions.lock"), "version: 'v0.0.3'\n");
  g(dir, "add", "--intent-to-add", ".github/workflows/actions.lock");
  const diff = g(dir, "diff", "--no-color", "--no-ext-diff", "--no-renames", "--binary", "--src-prefix=a/", "--dst-prefix=b/").stdout;
  g(dir, "reset", "-q");
  g(dir, "checkout", "--", ".");
  spawnSync("rm", ["-f", join(dir, ".github/workflows/actions.lock")]);
  const patch = join(mkdtempSync(join(tmpdir(), "p-")), "sha-pinning-fix.diff");
  writeFileSync(patch, diff);
  return { dir, bare, base, patch };
}
const KEYS = ["STEP", "EXPECTED_SHA", "HEAD_REF", "CHANGED_FILES", "WRITE_TOKEN", "PATCH", "BRANCH", "REMOTE_URL", "COMMIT_MESSAGE", "WORKING_DIRECTORY", "DOWNLOAD_DIR"];
async function go(fn: typeof run, dir: string, env: Record<string, string>) {
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, { GITHUB_WORKSPACE: dir, WORKING_DIRECTORY: "." }, env);
  const h = harness();
  await fn(h.ctx);
  return h;
}

test("commit composite: applies the patch (new actions.lock included), commits as the bot, pushes to file:// without auth", async () => {
  const f = fixture();
  const h = await go(runCommit, f.dir, { PATCH: f.patch, BRANCH: "feat/x", EXPECTED_SHA: f.base, REMOTE_URL: `file://${f.bare}` });
  assert.deepEqual(h.failed, []);
  assert.ok(validSha(h.out.commit));
  const tip = (p: string) => spawnSync("git", ["show", `refs/heads/feat/x:${p}`], { cwd: f.bare, encoding: "utf8" }).stdout;
  assert.match(tip(".github/workflows/a.yaml"), /checkout@v4\.3\.1/);
  assert.match(tip(".github/workflows/actions.lock"), /v0\.0\.3/);
  const log = spawnSync("git", ["log", "-1", "--format=%an <%ae>|%cn|%s|%P", "refs/heads/feat/x"], { cwd: f.bare, encoding: "utf8" }).stdout.trim();
  assert.equal(log, `github-actions[bot] <${BOT_EMAIL}>|github-actions[bot]|${COMMIT_MESSAGE}|${f.base}`);
  const push = h.envs[h.argv.findIndex((a) => a[1] === "push")];
  assert.ok(!("GIT_CONFIG_COUNT" in push) || push.GIT_CONFIG_COUNT === process.env.GIT_CONFIG_COUNT, "file:// push carries no auth header");
  assert.match(h.summary, /✅ pushed/);
});

test("commit composite: refuses a moved HEAD, an odd branch, a missing token on https, a foreign path", async () => {
  let f = fixture();
  let h = await go(runCommit, f.dir, { PATCH: f.patch, BRANCH: "feat/x", EXPECTED_SHA: "0".repeat(40), REMOTE_URL: `file://${f.bare}` });
  assert.match(h.failed[0], /HEAD moved/);
  assert.ok(!h.argv.some((a) => a[1] === "apply" || a[1] === "push"));
  h = await go(runCommit, f.dir, { PATCH: f.patch, BRANCH: "-f", EXPECTED_SHA: f.base, REMOTE_URL: `file://${f.bare}` });
  assert.match(h.failed[0], /unusual branch/);
  h = await go(runCommit, f.dir, { PATCH: f.patch, BRANCH: "feat/x", EXPECTED_SHA: f.base, REMOTE_URL: "https://github.com/o/r" });
  assert.match(h.failed[0], /token is required/);
  const evil = join(mkdtempSync(join(tmpdir(), "p-")), "evil.diff");
  writeFileSync(evil, "diff --git a/src/x.ts b/src/x.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/x.ts\n@@ -0,0 +1 @@\n+x\n");
  f = fixture();
  h = await go(runCommit, f.dir, { PATCH: evil, BRANCH: "feat/x", EXPECTED_SHA: f.base, REMOTE_URL: `file://${f.bare}` });
  assert.match(h.failed[0], /never writes: src\/x\.ts/);
  assert.ok(!existsSync(join(f.dir, "src/x.ts")));
});

test("commit composite: https push uses the env header, the token never appears in argv", async () => {
  const f = fixture();
  process.env.WRITE_TOKEN = TOKEN;
  const h = await go(runCommit, f.dir, { PATCH: f.patch, BRANCH: "feat/x", EXPECTED_SHA: f.base, REMOTE_URL: "https://github.com/o/r", WRITE_TOKEN: TOKEN });
  assert.deepEqual(h.failed, []);
  for (const a of h.argv) assert.ok(!a.join(" ").includes(TOKEN) && !a.join(" ").includes(B64));
  const i = h.argv.findIndex((a) => a[1] === "push");
  assert.deepEqual(h.argv[i], ["git", "push", "https://github.com/o/r", "HEAD:refs/heads/feat/x"]);
  assert.equal(h.envs[i].GIT_CONFIG_VALUE_0, `AUTHORIZATION: basic ${B64}`);
  assert.equal(process.env.WRITE_TOKEN, undefined, "the token is dropped from the process env");
  // the header env is only on the push, not on apply/commit
  for (const [j, a] of h.argv.entries()) if (a[1] !== "push") assert.notEqual(h.envs[j].GIT_CONFIG_VALUE_0, `AUTHORIZATION: basic ${B64}`);
});

test("commit composite: an empty patch is a no-op success", async () => {
  const f = fixture();
  const empty = join(mkdtempSync(join(tmpdir(), "p-")), "e.diff");
  writeFileSync(empty, "");
  const h = await go(runCommit, f.dir, { PATCH: empty, BRANCH: "feat/x", EXPECTED_SHA: f.base, REMOTE_URL: `file://${f.bare}` });
  assert.deepEqual(h.failed, []);
  assert.equal(h.out.commit, "");
});

test("guard stops when the branch moved; reset restores tracked files and removes new ones; locate", async () => {
  const f = fixture();
  assert.equal((await go(run, f.dir, { STEP: "guard", EXPECTED_SHA: f.base, HEAD_REF: "feat/x" })).failed.length, 0);
  let h = await go(run, f.dir, { STEP: "guard", EXPECTED_SHA: "0".repeat(40), HEAD_REF: "feat/x" });
  assert.match(h.failed[0], /branch moved/);
  writeFileSync(join(f.dir, ".github/workflows/a.yaml"), "changed\n");
  writeFileSync(join(f.dir, ".github/workflows/actions.lock"), "lock\n");
  h = await go(run, f.dir, { STEP: "reset", CHANGED_FILES: ".github/workflows/a.yaml,.github/workflows/actions.lock" });
  assert.deepEqual(h.failed, []);
  assert.equal(g(f.dir, "status", "--porcelain").stdout, "");
  assert.match(readFileSync(join(f.dir, ".github/workflows/a.yaml"), "utf8"), /checkout@v4\n/);
  const dl = mkdtempSync(join(tmpdir(), "dl-"));
  writeFileSync(join(dl, "sha-pinning-fix.diff"), "x");
  writeFileSync(join(dl, "base.sha"), `${f.base}\n`);
  h = await go(run, f.dir, { STEP: "locate", DOWNLOAD_DIR: dl });
  assert.deepEqual(h.failed, []);
  assert.equal(h.out.patch, join(dl, "sha-pinning-fix.diff"));
  assert.equal(h.out["base-sha"], f.base);
  assert.equal(h.out.bundle, "");
  h = await go(run, f.dir, { STEP: "locate", DOWNLOAD_DIR: mkdtempSync(join(tmpdir(), "dl-")) });
  assert.match(h.failed[0], /no \*\.diff/);
});
