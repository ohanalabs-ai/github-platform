import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACTIONS_LOCK_CHECKSUMS, actionsLockAsset, bool, helperDirs, ignoreDirsFor, installActionsLock, isIgnored, listCandidates,
  lockArgs, mergePins, nextStep, pinMethod, parseHunks, parsePorcelain, pinDockerArgs, relevantFiles, renderSummary, scopeToWorkdir,
  sha256Hex, splitList, toolEnv, truncate,
} from "./sha-pinning.ts";
import type { PinOpts, Report } from "./sha-pinning.ts";

const IMAGE = "ghcr.io/marcellodesales/github-actions-sha-pinning:develop-8e4f1da@sha256:24f63a4ba1466beb2c1492f48774a881140a8a85ccfea9323976cc98aea40ad0";

test("gh-actions-lock: x64/arm64 map to the pinned linux assets", () => {
  const a = actionsLockAsset("v0.5.1", "x64");
  assert.equal(a.asset, "linux-amd64");
  assert.equal(a.sha256, "94009f287cfcc046ff371824824c203a8a44c981ca2dac344052744897c29c3a");
  assert.equal(a.url, "https://github.com/github/gh-actions-lock/releases/download/v0.5.1/linux-amd64");
  assert.equal(actionsLockAsset("v0.5.1", "arm64").sha256, "b51f0ba96784950bf945272c7e0d3f9fb4c53d378b37070f8eb6cdbe71b190a8");
});

test("gh-actions-lock: unknown version / arch / latest are refused (no unpinned download)", () => {
  assert.throws(() => actionsLockAsset("latest", "x64"), /no pinned sha256/);
  assert.throws(() => actionsLockAsset("v0.6.0", "x64"), /no pinned sha256/);
  assert.throws(() => actionsLockAsset("", "x64"), /no pinned sha256/);
  assert.throws(() => actionsLockAsset("v0.5.1", "ia32"), /no release asset/);
});

test("installActionsLock verifies the sha256, writes 0755, and refuses a mismatch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ghal-"));
  const bytes = new TextEncoder().encode("#!/bin/sh\necho fake\n");
  const table = { "v9.9.9": { "linux-amd64": sha256Hex(bytes) } };
  const urls: string[] = [];
  const ok = async (url: string) => { urls.push(url); return { ok: true, status: 200, arrayBuffer: async () => bytes.buffer.slice(0) }; };
  const bin = await installActionsLock("v9.9.9", "x64", dir, ok, table);
  assert.equal(readFileSync(bin, "utf8"), "#!/bin/sh\necho fake\n");
  assert.equal(statSync(bin).mode & 0o777, 0o755);
  assert.deepEqual(urls, ["https://github.com/github/gh-actions-lock/releases/download/v9.9.9/linux-amd64"]);
  await installActionsLock("v9.9.9", "x64", dir, ok, table); // cached + still verified
  assert.equal(urls.length, 1);
  const bad = { "v9.9.9": { "linux-amd64": "0".repeat(64) } };
  await assert.rejects(installActionsLock("v9.9.9", "x64", mkdtempSync(join(tmpdir(), "ghal-")), ok, bad), /sha256 mismatch/);
  const notFound = async () => ({ ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) });
  await assert.rejects(installActionsLock("v9.9.9", "x64", mkdtempSync(join(tmpdir(), "ghal-")), notFound, table), /HTTP 404/);
  assert.ok(ACTIONS_LOCK_CHECKSUMS["v0.5.1"]);
});

test("relevantFiles keeps root workflows + any action.y?ml, drops removed and ignored files", () => {
  const files = relevantFiles([
    { filename: ".github/workflows/ci.yaml", status: "modified" },
    { filename: ".github/workflows/old.yml", status: "removed" },
    { filename: ".github/workflows/actions.lock", status: "added" },
    { filename: ".github/workflows/sub/x.yaml", status: "added" },
    { filename: "actions/a/action.yml", status: "added" },
    { filename: "action.yaml", status: "renamed" },
    { filename: "actions/x/testdata/repo/act/x/action.yaml", status: "added" },
    { filename: "README.md", status: "modified" },
    { filename: "x/testdata/repo/.github/workflows/fixture.yaml", status: "added" },
  ], ["testdata"]);
  assert.deepEqual(files, [".github/workflows/ci.yaml", "action.yaml", "actions/a/action.yml"]);
  assert.deepEqual(relevantFiles([]), []);
});

test("isIgnored / scopeToWorkdir / helperDirs / ignoreDirsFor", () => {
  assert.ok(isIgnored("a/testdata/b.yaml", ["testdata"]));
  assert.ok(!isIgnored("testdata.yaml", ["testdata"]));
  assert.ok(isIgnored("a/b/action.yaml", ["a/b"]));
  assert.ok(!isIgnored("a/bc/action.yaml", ["a/b"]));
  assert.deepEqual(scopeToWorkdir(["sub/.github/workflows/a.yaml", "other/x"], "sub"), [".github/workflows/a.yaml"]);
  assert.deepEqual(scopeToWorkdir(["a"], "."), ["a"]);
  assert.deepEqual(helperDirs("/ws/.sha-pinning-platform/actions/github/dependencies/sha-pinning", "/ws"), [".sha-pinning-platform"]);
  assert.deepEqual(helperDirs("/ws/actions/github/dependencies/sha-pinning", "/ws"), []); // in-repo: the dir IS the code under review
  assert.deepEqual(helperDirs("/home/runner/work/_actions/o/r/v1/x", "/ws"), []);
  const d = ignoreDirsFor(["testdata", ".git"], "/ws/.helpers/a", "/ws");
  assert.deepEqual(d, [".git", "node_modules", ".sha-pinning-platform", ".helpers", "testdata"]);
});

test("listCandidates walks workflows + action files, skipping ignored dirs", () => {
  const root = mkdtempSync(join(tmpdir(), "cand-"));
  for (const p of [".github/workflows/a.yaml", ".github/workflows/actions.lock", "act/x/action.yaml", "testdata/y/action.yml", ".sha-pinning-platform/z/action.yaml", "README.md"]) {
    mkdirSync(join(root, p, ".."), { recursive: true });
    writeFileSync(join(root, p), "x");
  }
  assert.deepEqual(listCandidates(root, [".sha-pinning-platform", "testdata"]), [".github/workflows/a.yaml", "act/x/action.yaml"]);
});

test("lockArgs: fix = flags + workflows; verify = --verify; never --accept-moved", () => {
  assert.deepEqual(lockArgs("fix", [], true), ["--ignore-local-actions"]);
  assert.deepEqual(lockArgs("fix", [".github/workflows/a.yaml"], false), [".github/workflows/a.yaml"]);
  assert.deepEqual(lockArgs("verify", ["a.yaml", "b.yaml"], true), ["--verify", "--ignore-local-actions", "a.yaml", "b.yaml"]);
  for (const m of ["fix", "verify"] as const) assert.ok(!lockArgs(m, ["--accept-moved", "-x"], true).includes("--accept-moved"));
  // pin-method inline: the fix keeps the inline SHAs (--no-narrow); verify takes no narrowing flag
  assert.deepEqual(lockArgs("fix", [], true, true), ["--ignore-local-actions", "--no-narrow"]);
  assert.deepEqual(lockArgs("verify", [], true, true), ["--verify", "--ignore-local-actions"]);
});

const opts = (o: Partial<PinOpts> = {}): PinOpts => ({
  image: IMAGE, workDir: "/ws", configFile: "/tmp/rt/gha-fix/gha-fix.yaml", uid: 1001, gid: 127,
  ignoreDirs: ignoreDirsFor([], "/ws/.sha-pinning-platform/x", "/ws"), ignoreOwners: ["actions"], ignoreRepos: [], files: [], strict: true, ...o,
});

test("pinDockerArgs: forced config + api url, token by NAME only, digest required", () => {
  const SECRET = "ghs_supersecretvalue";
  process.env.GITHUB_TOKEN = SECRET;
  const a = pinDockerArgs(opts({ files: [".github/workflows/a.yaml", "x/action.yaml"] }));
  const s = a.join(" ");
  assert.ok(s.includes("-c /etc/gha-fix/gha-fix.yaml"));
  assert.ok(s.includes("/tmp/rt/gha-fix/gha-fix.yaml:/etc/gha-fix/gha-fix.yaml:ro"));
  assert.ok(a.includes("GITHUB_API_URL=https://api.github.com"));
  const i = a.indexOf("GITHUB_TOKEN");
  assert.equal(a[i - 1], "-e");
  assert.ok(!a.some((x) => /^GITHUB_TOKEN=/.test(x)));
  assert.ok(!s.includes(SECRET));
  assert.ok(a.includes("-u") && a.includes("1001:127"));
  assert.ok(a.includes("HOME=/tmp"));
  assert.ok(a.indexOf(IMAGE) < a.indexOf("-c") && a.indexOf("-c") < a.indexOf("pin"));
  assert.ok(a.some((x) => x.startsWith("--ignore-dirs=") && x.includes(".sha-pinning-platform") && x.includes(".git")));
  assert.ok(a.includes("--restrict-to-files=.github/workflows/a.yaml,x/action.yaml"));
  assert.ok(a.includes("--ignore-owners=actions"));
  assert.ok(a.includes("--strict-pinning-202508"));
  assert.ok(!pinDockerArgs(opts({ strict: false })).includes("--strict-pinning-202508"));
  assert.ok(!pinDockerArgs(opts()).some((x) => x.startsWith("--restrict-to-files")));
  delete process.env.GITHUB_TOKEN;
});

test("pinDockerArgs refuses an image without a digest", () => {
  for (const image of ["ghcr.io/x/y:latest", "ghcr.io/x/y", "ghcr.io/x/y@sha256:abc", "--privileged@sha256:" + "a".repeat(64), ""]) {
    assert.throws(() => pinDockerArgs(opts({ image })), /digest-pinned/);
  }
  assert.throws(() => pinDockerArgs(opts({ workDir: "rel" })), /absolute/);
});

const WF = [
  "jobs:",
  "  build:",
  "    steps:",
  "      - uses: actions/checkout@v4",
  "  setup:",
  "    uses: ohanalabs-ai/github-platform/.github/workflows/vionix-cicd-setup.yaml@main",
  "",
].join("\n");
const WF_PINNED = WF
  .replace("actions/checkout@v4", "actions/checkout@34e114876b0b11c390a56381ad16ebd13914f8d5 # v4")
  .replace("vionix-cicd-setup.yaml@main", `vionix-cicd-setup.yaml@${"a".repeat(40)} # main`);

test("mergePins: lockfile on → only reusable-workflow call lines are taken from gha-fix", () => {
  const m = mergePins(WF, WF_PINNED, true);
  assert.ok(m.content.includes("actions/checkout@v4\n"), "step pin left to the lockfile");
  assert.ok(m.content.includes(`vionix-cicd-setup.yaml@${"a".repeat(40)} # main`));
  assert.equal(m.kept, 1);
  assert.equal(m.dropped, 1);
});

test("mergePins: lockfile off / action files keep gha-fix output whole; line-count change keeps the original", () => {
  assert.equal(mergePins(WF, WF_PINNED, false).content, WF_PINNED);
  const act = "runs:\n  steps:\n    - uses: actions/cache@v4\n";
  const actPinned = `runs:\n  steps:\n    - uses: actions/cache@${"b".repeat(40)} # v4\n`;
  assert.equal(mergePins(act, actPinned, true, "action").content, actPinned);
  const m = mergePins(WF, WF_PINNED + "extra\n", true);
  assert.equal(m.content, WF);
  assert.match(m.warning || "", /line count/);
  assert.equal(mergePins(WF, WF, true).content, WF);
  // a quoted reusable call is recognized too
  const q = `    uses: "o/r/.github/workflows/x.yml@main"`;
  assert.equal(mergePins(q, `    uses: "o/r/.github/workflows/x.yml@${"c".repeat(40)}" # main`, true).kept, 1);
});

test("parsePorcelain / parseHunks", () => {
  assert.deepEqual(parsePorcelain(" M .github/workflows/a.yaml\0?? .github/workflows/actions.lock\0R  new.yaml\0old.yaml\0"), [
    { code: " M", path: ".github/workflows/a.yaml" },
    { code: "??", path: ".github/workflows/actions.lock" },
    { code: "R ", path: "new.yaml" },
  ]);
  assert.deepEqual(parsePorcelain(""), []);
  const diff = [
    "diff --git a/.github/workflows/a.yaml b/.github/workflows/a.yaml",
    "--- a/.github/workflows/a.yaml",
    "+++ b/.github/workflows/a.yaml",
    "@@ -4 +4 @@ jobs:",
    "-      - uses: actions/checkout@v4",
    "+      - uses: actions/checkout@v4.3.1",
    "@@ -10,0 +11,3 @@",
    "diff --git a/.github/workflows/actions.lock b/.github/workflows/actions.lock",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/.github/workflows/actions.lock",
    "@@ -0,0 +1,20 @@",
  ].join("\n");
  assert.deepEqual(parseHunks(diff), [
    { file: ".github/workflows/a.yaml", line: 4, count: 1 },
    { file: ".github/workflows/a.yaml", line: 11, count: 3 },
    { file: ".github/workflows/actions.lock", line: 1, count: 20 },
  ]);
});

test("splitList / bool / truncate", () => {
  assert.deepEqual(splitList(" a, b\nc  d,,"), ["a", "b", "c", "d"]);
  assert.deepEqual(splitList(undefined), []);
  assert.equal(bool("", true), true);
  assert.equal(bool("FALSE", true), false);
  assert.equal(bool("true", false), true);
  assert.equal(truncate("abc", 10), "abc");
  assert.match(truncate("x".repeat(100), 10), /^x{10}\n… \(truncated: 90 more/);
});

const rep = (o: Partial<Report> = {}): Report => ({
  mode: "verify", method: "inline", lockfile: "ok", pin: "ok", lockFiles: [], pinFiles: [], changedFiles: [], diff: "", lockOutput: "", notes: [], failed: false, ...o,
});

test("pinMethod: inline default, lockfile, invalid values and impossible combinations are refused", () => {
  assert.equal(pinMethod("", true, true), "inline");
  assert.equal(pinMethod(undefined, true, false), "inline");
  assert.equal(pinMethod(" lockfile ", false, true), "lockfile");
  assert.throws(() => pinMethod("both", true, true), /inline \| lockfile/);
  assert.throws(() => pinMethod("inline", false, true), /needs pin: true/);
  assert.throws(() => pinMethod("lockfile", true, false), /needs lockfile: true/);
});

test("summary: table on every outcome, diff block, next step", () => {
  assert.match(renderSummary(rep()), /pin-method `inline`[\s\S]*every `uses:`[\s\S]*--no-narrow/);
  assert.match(renderSummary(rep({ method: "lockfile" })), /pin-method `lockfile`[\s\S]*reusable-workflow calls/);
  assert.match(nextStep(rep({ changedFiles: ["a"] })), /--no-narrow/);
  assert.doesNotMatch(nextStep(rep({ method: "lockfile", changedFiles: ["a"] })), /--no-narrow/);
  assert.match(nextStep(rep()), /nothing to do/);
  assert.match(nextStep(rep({ changedFiles: ["a"] })), /mode: fix/);
  assert.match(nextStep(rep({ mode: "fix", changedFiles: ["a"] })), /calling workflow commits/);
  assert.match(nextStep(rep({ pin: "error" })), /tool failed/);
  assert.match(nextStep(rep({ lockfile: "findings" })), /mode: fix/);
  const md = renderSummary(rep({ pin: "findings", pinFiles: ["x/action.yaml"], changedFiles: ["x/action.yaml"], diff: "-a\n+b\n```", failed: true, notes: ["n1"] }));
  assert.match(md, /\| 🔒 gh-actions-lock .* ✅ ok/);
  assert.match(md, /\| 📌 gha-fix .* ⚠️ findings \| `x\/action.yaml` \|/);
  assert.match(md, /```diff\n-a\n\+b\nˋˋˋ\n```/);
  assert.match(md, /- n1/);
  assert.match(md, /❌ failed/);
  assert.match(renderSummary(rep({ lockfile: "skipped", pin: "skipped" })), /⏭️ skipped[\s\S]*⏭️ skipped/);
});

// ── run(): the whole verify → fix → verify cycle against a real git repo built from testdata/repo, with fake tools ──
import { cpSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import run from "./sha-pinning.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const TOKEN = "ghs_readonlylookuptokenvalue";

function fakeEnv(root: string, mode: string, extra: Record<string, string> = {}) {
  Object.assign(process.env, {
    MODE: mode, PIN_METHOD: "", GITHUB_WORKSPACE: root, WORKING_DIRECTORY: ".", RUNNER_TEMP: mkdtempSync(join(tmpdir(), "rt-")),
    LOCKFILE: "true", LOCKFILE_WORKFLOWS: "", IGNORE_LOCAL_ACTIONS: "true", ACTIONS_LOCK_VERSION: "v0.5.1", PIN: "true",
    PIN_SCOPE: "all", PIN_IMAGE: IMAGE, IGNORE_OWNERS: "", IGNORE_REPOS: "", IGNORE_DIRS: "", STRICT_PINNING: "true",
    FAIL_ON_FINDINGS: "true", LOOKUP_TOKEN: TOKEN, ACTION_PATH: "/elsewhere/sha-pinning", ...extra,
  });
}

function harness() {
  const calls: { cmd: string; args: string[]; token?: string }[] = [];
  const outputs: Record<string, string> = {};
  const errors: { msg: string; props: Record<string, unknown> }[] = [];
  const failed: string[] = [];
  let summary = "";
  const sh = (cmd: string, args: string[], cwd: string) => {
    const r = spawnSync(cmd, args, { cwd, encoding: "utf8" });
    return { exitCode: r.status ?? 1, stdout: r.stdout || "", stderr: r.stderr || "" };
  };
  const edit = (f: string, from: string, to: string) => { if (existsSync(f)) writeFileSync(f, readFileSync(f, "utf8").replace(from, to)); };
  const exec = {
    getExecOutput: async (cmd: string, args: string[], o: { cwd: string; env?: Record<string, string> }) => {
      if (cmd === "git") return sh("git", args, o.cwd);
      if (cmd === "docker") { // fake gha-fix: pins EVERYTHING it sees, like the real one
        calls.push({ cmd, args, token: o.env?.GITHUB_TOKEN });
        edit(join(o.cwd, ".github/workflows/fixture.yaml"), "actions/checkout@v4\n", `actions/checkout@${SHA_B} # v4\n`);
        edit(join(o.cwd, ".github/workflows/fixture.yaml"), "vionix-cicd-setup.yaml@main", `vionix-cicd-setup.yaml@${SHA_A} # main`);
        edit(join(o.cwd, "act/x/action.yaml"), "actions/cache@v4\n", `actions/cache@${SHA_B} # v4\n`);
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      // fake gh-actions-lock
      calls.push({ cmd: "gh-actions-lock", args, token: o.env?.GH_TOKEN });
      const lock = join(o.cwd, ".github/workflows/actions.lock");
      if (args.includes("--verify")) return existsSync(lock) ? { exitCode: 0, stdout: "ok", stderr: "" } : { exitCode: 1, stdout: "", stderr: "actions.lock missing" };
      const noNarrow = args.includes("--no-narrow");
      if (!noNarrow) edit(join(o.cwd, ".github/workflows/fixture.yaml"), "actions/checkout@v4\n", "actions/checkout@v4.3.1\n");
      writeFileSync(lock, `# fake lock\n'actions/checkout@${noNarrow ? SHA_B : "v4.3.1"}':\n'actions/attest@${SHA_A}':\n`);
      return { exitCode: 0, stdout: "wrote actions.lock", stderr: "" };
    },
  };
  const core = {
    setSecret: () => {}, info: () => {}, warning: () => {},
    setOutput: (k: string, v: string) => { outputs[k] = v; },
    error: (msg: string, props: Record<string, unknown>) => { errors.push({ msg, props }); },
    setFailed: (m: string) => { failed.push(m); },
    summary: { addRaw: (t: string) => ({ write: async () => { summary += t; } }) },
  };
  const ctx = { core, exec, github: {}, context: { eventName: "workflow_dispatch", payload: {}, repo: { owner: "o", repo: "r" } } };
  return { ctx, calls, outputs, errors, failed, get summary() { return summary; } };
}

const fakeInstall = async () => "/fake/gh-actions-lock";

function fixtureRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "fixture-"));
  cpSync(join(fileURLToPath(new URL(".", import.meta.url)), "testdata/repo"), root, { recursive: true });
  for (const a of [["init", "-q", "-b", "main"], ["-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "fixture"]]) {
    assert.equal(spawnSync("git", a, { cwd: root }).status, 0);
  }
  return root;
}
const commitAll = (root: string, m: string) => {
  assert.equal(spawnSync("git", ["add", "-A"], { cwd: root }).status, 0);
  assert.equal(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", m], { cwd: root }).status, 0);
};

test("run() pin-method inline (default): every uses SHA-pinned inline, lockfile under them with --no-narrow", async () => {
  const root = fixtureRepo();
  fakeEnv(root, "verify", { PIN_METHOD: "" });
  let h = harness();
  let r = await run(h.ctx, { install: fakeInstall });
  assert.equal(h.outputs["pin-method"], "inline");
  assert.equal(h.outputs.changed, "true");
  assert.ok(r.diff.includes(`checkout@${SHA_B} # v4`), "inline: the step pin is NOT left to the lockfile");
  assert.equal(spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).stdout, "");

  fakeEnv(root, "fix", { PIN_METHOD: "inline" });
  h = harness();
  r = await run(h.ctx, { install: fakeInstall });
  assert.equal(h.failed.length, 0, h.failed.join());
  const lockCall = h.calls.find((c) => c.cmd === "gh-actions-lock");
  assert.ok(lockCall?.args.includes("--no-narrow"), "inline fix runs gh-actions-lock --no-narrow");
  const wf = readFileSync(join(root, ".github/workflows/fixture.yaml"), "utf8");
  assert.match(wf, new RegExp(`actions/checkout@${SHA_B} # v4\n`), "the inline SHA survived the lockfile run");
  assert.doesNotMatch(wf, /checkout@v4\.3\.1/);
  assert.match(readFileSync(join(root, ".github/workflows/actions.lock"), "utf8"), /actions\/attest@/);
  assert.match(h.summary, /pin-method `inline`/);

  commitAll(root, "pin");
  fakeEnv(root, "verify", { PIN_METHOD: "inline" });
  h = harness();
  await run(h.ctx, { install: fakeInstall });
  assert.equal(h.failed.length, 0, h.failed.join());
  assert.equal(h.outputs.changed, "false");
});

test("run(): an invalid pin-method fails before any tool runs and still writes the summary", async () => {
  const root = fixtureRepo();
  fakeEnv(root, "verify", { PIN_METHOD: "both" });
  const h = harness();
  await run(h.ctx, { install: fakeInstall });
  assert.equal(h.calls.length, 0);
  assert.equal(h.failed.length, 1);
  assert.match(h.summary, /inline \| lockfile/);
});

test("run() pin-method lockfile: verify finds + restores, fix pins + locks, verify again is green", async () => {
  const root = fixtureRepo();
  const orig = readFileSync(join(root, ".github/workflows/fixture.yaml"), "utf8");

  // 1. verify: findings, annotations, tree restored, failed
  fakeEnv(root, "verify", { PIN_METHOD: "lockfile" });
  let h = harness();
  let r = await run(h.ctx, { install: fakeInstall });
  assert.equal(h.outputs.changed, "true");
  assert.equal(h.outputs["lockfile-result"], "findings");
  assert.equal(h.outputs["pin-result"], "findings");
  assert.deepEqual(h.outputs["changed-files"].split(","), [".github/workflows/fixture.yaml", "act/x/action.yaml"]);
  assert.equal(h.failed.length, 1);
  assert.ok(h.errors.some((e) => e.props.file === ".github/workflows/fixture.yaml"));
  assert.ok(h.errors.some((e) => e.props.file === "act/x/action.yaml"));
  assert.equal(readFileSync(join(root, ".github/workflows/fixture.yaml"), "utf8"), orig, "verify restored the tree");
  assert.equal(spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).stdout, "");
  assert.match(h.summary, /```diff[\s\S]*vionix-cicd-setup\.yaml@a{40}/);
  assert.ok(!r.diff.includes(`checkout@${SHA_B}`), "the step pin was left to the lockfile");
  // tokens: env only, never argv
  for (const c of h.calls) { assert.equal(c.token, TOKEN); assert.ok(!c.args.join(" ").includes(TOKEN)); }
  assert.ok(h.calls.find((c) => c.cmd === "gh-actions-lock")?.args.includes("--verify"));

  // 2. fix: changes stay, actions.lock created, nothing fails
  fakeEnv(root, "fix", { PIN_METHOD: "lockfile" });
  h = harness();
  r = await run(h.ctx, { install: fakeInstall });
  assert.equal(h.failed.length, 0, h.failed.join());
  assert.equal(h.outputs.changed, "true");
  assert.deepEqual(h.outputs["changed-files"].split(","), [".github/workflows/actions.lock", ".github/workflows/fixture.yaml", "act/x/action.yaml"]);
  const wf = readFileSync(join(root, ".github/workflows/fixture.yaml"), "utf8");
  assert.match(wf, /actions\/checkout@v4\.3\.1\n/);
  assert.match(wf, new RegExp(`vionix-cicd-setup\\.yaml@${SHA_A} # main`));
  assert.match(readFileSync(join(root, "act/x/action.yaml"), "utf8"), new RegExp(`actions/cache@${SHA_B}`));
  assert.ok(existsSync(join(root, ".github/workflows/actions.lock")));
  assert.ok(existsSync(h.outputs["diff-file"]));
  // the published patch applies to a clean clone of the base (actions.lock included) — what the commit composite does
  const clone = mkdtempSync(join(tmpdir(), "clone-"));
  assert.equal(spawnSync("git", ["clone", "-q", root, clone]).status, 0);
  const ap = spawnSync("git", ["apply", "--index", "--binary", h.outputs["diff-file"]], { cwd: clone, encoding: "utf8" });
  assert.equal(ap.status, 0, ap.stderr);
  assert.ok(existsSync(join(clone, ".github/workflows/actions.lock")));
  assert.equal(readFileSync(join(clone, "act/x/action.yaml"), "utf8"), readFileSync(join(root, "act/x/action.yaml"), "utf8"));

  // 3. commit, verify again: green
  assert.equal(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "pin"], { cwd: root }).status, 0);
  assert.equal(spawnSync("git", ["add", "-A"], { cwd: root }).status, 0);
  assert.equal(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "lock"], { cwd: root }).status, 0);
  fakeEnv(root, "verify", { PIN_METHOD: "lockfile" });
  h = harness();
  r = await run(h.ctx, { install: fakeInstall });
  assert.equal(h.failed.length, 0, h.failed.join());
  assert.equal(h.outputs.changed, "false");
  assert.equal(h.outputs["pin-method"], "lockfile");
  assert.equal(h.outputs["lockfile-result"], "ok");
  assert.equal(h.outputs["pin-result"], "ok");
  assert.match(h.summary, /nothing to do/);
});

test("run(): a tool error fails the run, discards gha-fix edits, still writes the summary", async () => {
  const root = mkdtempSync(join(tmpdir(), "fixture-"));
  cpSync(join(fileURLToPath(new URL(".", import.meta.url)), "testdata/repo"), root, { recursive: true });
  spawnSync("git", ["init", "-q"], { cwd: root });
  spawnSync("git", ["add", "-A"], { cwd: root });
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "f"], { cwd: root });
  fakeEnv(root, "fix", { PIN_IMAGE: "ghcr.io/x/y:latest", LOCKFILE: "false" });
  const h = harness();
  await run(h.ctx, { install: fakeInstall });
  assert.equal(h.outputs["pin-result"], "error");
  assert.equal(h.outputs["lockfile-result"], "skipped");
  assert.equal(h.failed.length, 1);
  assert.match(h.summary, /digest-pinned/);
  assert.equal(spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).stdout, "");
});

test("toolEnv strips the job's identity (OIDC request, runtime tokens, INPUT_*, other tokens) and sets exactly one token", () => {
  const env = toolEnv({
    PATH: "/usr/bin", HOME: "/home/runner", RUNNER_TEMP: "/tmp/r",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-req", ACTIONS_ID_TOKEN_REQUEST_URL: "https://x", ACTIONS_RUNTIME_TOKEN: "rt",
    ACTIONS_CACHE_URL: "https://c", ACTIONS_RESULTS_URL: "https://r", "INPUT_GITHUB-TOKEN": "ghs_input", VAULT_TOKEN: "hvs.x",
    GH_TOKEN: "stale", GITHUB_TOKEN: "stale2", UNDEF: undefined,
  }, "GH_TOKEN", "ghs_read");
  assert.deepEqual(env, { PATH: "/usr/bin", HOME: "/home/runner", RUNNER_TEMP: "/tmp/r", GH_TOKEN: "ghs_read" });
  assert.equal(toolEnv({}, "GITHUB_TOKEN", "t").GITHUB_TOKEN, "t");
});

test("selftest helpers: fixture repo + fixedProblems", async () => {
  const { fixture, fixedProblems, readFixed } = await import("./selftest.ts");
  process.env.RUNNER_TEMP = mkdtempSync(join(tmpdir(), "rt-"));
  const out: Record<string, string> = {};
  const exec = { getExecOutput: async (c: string, a: string[], o: { cwd: string }) => {
    const r = spawnSync(c, a, { cwd: o.cwd, encoding: "utf8" }); return { exitCode: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
  } };
  const { dir, sha } = await fixture({ core: { setOutput: (k: string, v: string) => { out[k] = v; } }, exec });
  assert.match(sha, /^[0-9a-f]{40}$/);
  assert.equal(out.dir, dir);
  assert.equal(spawnSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8" }).stdout, "");
  assert.equal(readFixed(dir).length, 6, "the untouched fixture has every inline problem");
  assert.equal(readFixed(dir, "lockfile").length, 6, "… and every lockfile problem");
  const call = `    uses: ohanalabs-ai/github-platform/.github/workflows/vionix-cicd-setup.yaml@${SHA_A} # main\n`;
  const act = `    - uses: actions/cache@${SHA_B} # v4\n`;
  const lock = `'actions/attest@${SHA_A}':\n`;
  const inl = `      - uses: actions/checkout@${SHA_B} # v4\n      - uses: actions/attest-build-provenance@${SHA_A} # v3\n${call}`;
  const tag = `      - uses: actions/checkout@v4.3.1\n      - uses: actions/attest-build-provenance@v3.2.0\n${call}`;
  assert.deepEqual(fixedProblems("inline", inl, act, lock), []);
  assert.deepEqual(fixedProblems("lockfile", tag, act, lock), []);
  assert.match(fixedProblems("inline", tag, act, lock).join(), /not SHA-pinned inline/);
  assert.match(fixedProblems("inline", inl, act, "'actions/checkout@v4':\n").join(), /transitive actions\/attest/);
});
