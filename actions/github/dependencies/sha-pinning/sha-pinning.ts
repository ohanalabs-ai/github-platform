// 📌 sha-pinning — GitHub Actions supply-chain pinning for a repository, with TWO tools and a fixed division of labour
// (INTEGRATE-269):
//
//   • gh-actions-lock (github/gh-actions-lock, pinned binary + sha256): owns the STEP-level `uses:` of workflow files —
//     it narrows `@v4` to an exact tag and records every resolved commit (and its transitive actions) in
//     `.github/workflows/actions.lock`.
//   • gha-fix (ghcr.io/marcellodesales/github-actions-sha-pinning, digest-pinned image): owns what the lockfile cannot
//     lock — reusable-workflow calls (`jobs.<id>.uses: o/r/.github/workflows/x.yaml@ref`, upstream #179) and composite
//     `action.y?ml` files — rewriting them to `@<40-hex sha> # <ref>`. When the lockfile is on, gha-fix's rewrites of
//     step-level `uses:` in lock-owned workflow files are DROPPED (mergePins), so the two tools never fight.
//
// pin-method (what a `uses:` line looks like after a fix):
//   • inline   (default) gha-fix SHA-pins EVERY `uses:` inline (`o/r@<40 hex> # vX`) — what StepSecurity, OpenSSF
//              Scorecard, zizmor & co. read. With `lockfile: true` gh-actions-lock then runs with `--no-narrow`: it keeps
//              the inline SHAs and still writes actions.lock, which ALSO locks the transitive actions of remote composites
//              (the part no inline pin can reach) — verified 2026-12-28 with the pinned v0.5.1 binary.
//   • lockfile           step `uses:` become exact tags (`@v4` → `@v4.3.1`), the commit lives only in actions.lock;
//              gha-fix keeps reusable-workflow calls + action files (mergePins below). Needs `lockfile: true`.
//
// Order: gha-fix → mergePins → gh-actions-lock (fix) / `--verify`. `verify` mode collects the diff, annotates it, writes it
// to the summary and RESTORES the tree; `fix` mode leaves the changes in place (the caller workflow commits — this
// module never commits). Every run writes a job summary.
//
// Security: the READ token (`lookup-token`) is the only token either tool sees — gh-actions-lock gets it as GH_TOKEN in
// its process env, gha-fix as `-e GITHUB_TOKEN` (name only; the value travels in the docker client's env). Never argv.
// gha-fix reads `./gha-fix.yaml` from the (PR-controlled) workspace by default, and that config can set
// `pin.api-server` — i.e. send the token to any host. We always pass `-c /etc/gha-fix/gha-fix.yaml` (an empty file
// mounted read-only) and `GITHUB_API_URL=https://api.github.com`.
//
// env: MODE, PIN_METHOD, WORKING_DIRECTORY, LOCKFILE, LOCKFILE_WORKFLOWS, IGNORE_LOCAL_ACTIONS, ACTIONS_LOCK_VERSION, PIN, PIN_SCOPE,
//      PIN_IMAGE, IGNORE_OWNERS, IGNORE_REPOS, IGNORE_DIRS, STRICT_PINNING, FAIL_ON_FINDINGS, LOOKUP_TOKEN, ACTION_PATH,
//      RUNNER_TEMP, GITHUB_WORKSPACE.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
export interface Ctx { core: Any; github: Any; context: Any; exec: Any }

export type Result = "ok" | "findings" | "error" | "skipped";
export type Mode = "verify" | "fix";
export type PinMethod = "inline" | "lockfile";
export const PIN_METHODS: PinMethod[] = ["inline", "lockfile"];
// The method + the tool switches it needs; throws on an invalid combination (never silently degrade a pin policy).
export function pinMethod(raw: string | undefined, pinOn: boolean, lockOn: boolean): PinMethod {
  const m = (raw ?? "").trim() || "inline";
  if (!PIN_METHODS.includes(m as PinMethod)) throw new Error(`pin-method must be one of ${PIN_METHODS.join(" | ")}, got '${m}'`);
  if (m === "inline" && !pinOn) throw new Error("pin-method inline needs pin: true (gha-fix writes the inline SHAs)");
  if (m === "lockfile" && !lockOn) throw new Error("pin-method lockfile needs lockfile: true (the commit lives only in actions.lock)");
  return m as PinMethod;
}

// ── gh-actions-lock: pinned releases only ─────────────────────────────────────────────────────────────────────
// sha256 of the release assets (verified 2026-12-28; build provenance release.yml@refs/tags/v0.5.1). A version
// that is not in this table cannot be installed: no "latest", no unpinned download. Add a row to upgrade.
export const ACTIONS_LOCK_CHECKSUMS: Record<string, Record<string, string>> = {
  "v0.5.1": {
    "linux-amd64": "94009f287cfcc046ff371824824c203a8a44c981ca2dac344052744897c29c3a",
    "linux-arm64": "b51f0ba96784950bf945272c7e0d3f9fb4c53d378b37070f8eb6cdbe71b190a8",
  },
};
const ARCH: Record<string, string> = { x64: "linux-amd64", arm64: "linux-arm64" };

export interface Asset { version: string; asset: string; url: string; sha256: string }

export function actionsLockAsset(version: string, arch: string, table = ACTIONS_LOCK_CHECKSUMS): Asset {
  const v = (version || "").trim();
  const asset = ARCH[arch];
  if (!asset) throw new Error(`gh-actions-lock: no release asset for arch '${arch}' (supported: ${Object.keys(ARCH).join(", ")})`);
  const sha256 = table[v]?.[asset];
  if (!sha256) {
    throw new Error(`gh-actions-lock ${v || "(empty)"}/${asset}: no pinned sha256 — only ${Object.keys(table).join(", ")} can be installed (add a checksum row to upgrade)`);
  }
  return { version: v, asset, sha256, url: `https://github.com/github/gh-actions-lock/releases/download/${v}/${asset}` };
}

export const sha256Hex = (buf: Uint8Array): string => createHash("sha256").update(buf).digest("hex");

// Download the pinned release asset into `dir` (RUNNER_TEMP), verify its sha256, chmod 0755. `fetchImpl` and `table`
// are injectable for the tests. Returns the binary path.
export async function installActionsLock(
  version: string,
  arch: string,
  dir: string,
  fetchImpl: (url: string, init?: Any) => Promise<Any> = fetch,
  table = ACTIONS_LOCK_CHECKSUMS,
): Promise<string> {
  const a = actionsLockAsset(version, arch, table);
  const bin = join(dir, `gh-actions-lock-${a.version}-${a.asset}`);
  if (existsSync(bin) && sha256Hex(readFileSync(bin)) === a.sha256) return bin;
  const r = await fetchImpl(a.url, { redirect: "follow" });
  if (!r.ok) throw new Error(`gh-actions-lock download ${a.url}: HTTP ${r.status}`);
  const buf = new Uint8Array(await r.arrayBuffer());
  const got = sha256Hex(buf);
  if (got !== a.sha256) throw new Error(`gh-actions-lock ${a.version}/${a.asset}: sha256 mismatch (got ${got}, pinned ${a.sha256}) — refusing to run it`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(bin, buf);
  chmodSync(bin, 0o755);
  return bin;
}

// ── inputs ─────────────────────────────────────────────────────────────────────────────────────────────────────
export const splitList = (s: string | undefined): string[] => (s || "").split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
export const bool = (s: string | undefined, dflt: boolean): boolean => {
  const v = (s ?? "").trim().toLowerCase();
  return v === "" ? dflt : v === "true";
};

// ── which files are in scope ───────────────────────────────────────────────────────────────────────────────────
export const WORKFLOW_RE = /^\.github\/workflows\/[^/]+\.ya?ml$/;
export const ACTION_RE = /(^|\/)action\.ya?ml$/;
export const isWorkflowFile = (p: string): boolean => WORKFLOW_RE.test(p);
export const isActionFile = (p: string): boolean => ACTION_RE.test(p);
export const LOCKFILE_PATH = ".github/workflows/actions.lock";

// A path is ignored when one of its directory segments equals an ignore entry, or (for entries with a slash) it
// starts with the entry.
export function isIgnored(path: string, ignoreDirs: string[]): boolean {
  const segs = path.split("/").slice(0, -1);
  return ignoreDirs.some((d) => {
    const e = d.replace(/^\.\//, "").replace(/\/+$/, "");
    if (!e) return false;
    return e.includes("/") ? path === e || path.startsWith(`${e}/`) : segs.includes(e);
  });
}

export interface PrFile { filename: string; status?: string }

// The PR's changed files that the tools act on: root `.github/workflows/*.y?ml` and any `**/action.y?ml`, minus
// removed files (and minus ignored directories).
export function relevantFiles(prFiles: PrFile[], ignoreDirs: string[] = []): string[] {
  const out = new Set<string>();
  for (const f of prFiles) {
    if (!f?.filename || f.status === "removed") continue;
    if (!(isWorkflowFile(f.filename) || isActionFile(f.filename))) continue;
    if (isIgnored(f.filename, ignoreDirs)) continue;
    out.add(f.filename);
  }
  return [...out].sort();
}

// PR paths are repo-relative; the tools run in `working-directory`. Keep the files under it, relative to it.
export function scopeToWorkdir(files: string[], workdirRel: string): string[] {
  const wd = workdirRel.replace(/^\.\/?/, "").replace(/\/+$/, "");
  if (!wd) return files;
  return files.filter((f) => f.startsWith(`${wd}/`)).map((f) => f.slice(wd.length + 1));
}

// Directories never handed to gha-fix: VCS/vendor dirs, the helper checkouts reusable workflows create (dot-dirs such
// as `.sha-pinning-platform` — a copy of THIS repo's actions/, not the caller's code) and the caller's ignore-dirs.
export const DEFAULT_IGNORE_DIRS = [".git", "node_modules", ".sha-pinning-platform"];
export function helperDirs(actionPath: string, workDir: string): string[] {
  if (!actionPath || !workDir) return [];
  const rel = relative(resolve(workDir), resolve(actionPath));
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return [];
  const top = rel.split(sep)[0];
  return top.startsWith(".") ? [top] : [];
}
export function ignoreDirsFor(userDirs: string[], actionPath: string, workDir: string): string[] {
  return [...new Set([...DEFAULT_IGNORE_DIRS, ...helperDirs(actionPath, workDir), ...userDirs])];
}

// Every workflow / action file under `root` (for `pin-scope: all` and snapshots), relative, sorted.
export function listCandidates(root: string, ignoreDirs: string[]): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    const abs = rel ? join(root, rel) : root;
    let names: string[] = [];
    try { names = readdirSync(abs); } catch { return; }
    for (const n of names) {
      const p = rel ? `${rel}/${n}` : n;
      let st;
      try { st = statSync(join(root, p)); } catch { continue; }
      if (st.isDirectory()) {
        if (isIgnored(`${p}/x`, ignoreDirs)) continue;
        walk(p);
      } else if ((isWorkflowFile(p) || isActionFile(p)) && !isIgnored(p, ignoreDirs)) {
        out.push(p);
      }
    }
  };
  walk("");
  return out.sort();
}

// ── argv builders (asserted in the tests: never a token, never --accept-moved) ─────────────────────────────────────
// `noNarrow` (pin-method inline): keep the inline SHAs / refs exactly as written and only add the lock.
export function lockArgs(mode: Mode, workflows: string[], ignoreLocal: boolean, noNarrow = false): string[] {
  const flags: string[] = [];
  if (mode === "verify") flags.push("--verify");
  if (ignoreLocal) flags.push("--ignore-local-actions");
  if (noNarrow && mode === "fix") flags.push("--no-narrow");
  const wf = workflows.filter((w) => w !== "--accept-moved" && !w.startsWith("-"));
  return [...flags, ...wf];
}

// The env a tool process gets: the runner env MINUS what would let it act as this job — the OIDC request token/URL
// (the fix job has id-token: write → Vault), the Actions runtime/cache tokens, and github-script's INPUT_* (carries the
// github-token input). Plus exactly one token, under the name the tool reads.
const TOOL_ENV_DENY = /^(ACTIONS_ID_TOKEN_REQUEST_|ACTIONS_RUNTIME_|ACTIONS_CACHE_|ACTIONS_RESULTS_|INPUT_)|^(GITHUB_TOKEN|GH_TOKEN|VAULT_TOKEN)$/;
export function toolEnv(base: Record<string, string | undefined>, name: "GITHUB_TOKEN" | "GH_TOKEN", token: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && !TOOL_ENV_DENY.test(k)) out[k] = v;
  out[name] = token;
  return out;
}

export const GHA_FIX_CONFIG = "/etc/gha-fix/gha-fix.yaml";
export const IMAGE_RE = /^[a-z0-9][a-z0-9._\-/:]*@sha256:[0-9a-f]{64}$/;

export interface PinOpts {
  image: string;
  workDir: string; // absolute
  configFile: string; // absolute host path of the empty config written to RUNNER_TEMP
  uid: number;
  gid: number;
  ignoreDirs: string[];
  ignoreOwners: string[];
  ignoreRepos: string[];
  files: string[]; // [] = the whole working directory
  strict: boolean;
}

export function pinDockerArgs(o: PinOpts): string[] {
  if (!IMAGE_RE.test(o.image || "")) throw new Error(`pin-image must be digest-pinned (<image>@sha256:<64 hex>), got '${o.image}'`);
  if (!isAbsolute(o.workDir) || !isAbsolute(o.configFile)) throw new Error("pinDockerArgs: workDir and configFile must be absolute");
  const args = [
    "run", "--rm",
    "-u", `${o.uid}:${o.gid}`,
    "-v", `${o.workDir}:${o.workDir}`,
    "-v", `${o.configFile}:${GHA_FIX_CONFIG}:ro`,
    "-w", o.workDir,
    "-e", "HOME=/tmp",
    "-e", "GITHUB_TOKEN", // NAME only: docker copies the value from its own env — never argv
    "-e", "GITHUB_API_URL=https://api.github.com",
    o.image,
    // global flags before the sub-command
    "-c", GHA_FIX_CONFIG,
  ];
  if (o.ignoreDirs.length) args.push(`--ignore-dirs=${o.ignoreDirs.join(",")}`);
  args.push("pin");
  if (o.ignoreOwners.length) args.push(`--ignore-owners=${o.ignoreOwners.join(",")}`);
  if (o.ignoreRepos.length) args.push(`--ignore-repos=${o.ignoreRepos.join(",")}`);
  if (o.files.length) args.push(`--restrict-to-files=${o.files.join(",")}`);
  if (o.strict) args.push("--strict-pinning-202508");
  return args;
}

// ── division of labour ─────────────────────────────────────────────────────────────────────────────────────────
// `lockOwned` = this file's step-level `uses:` belong to the lockfile. Then, from gha-fix's rewrite, keep ONLY the
// changed lines whose `uses:` value is a reusable-workflow call (`/.github/workflows/`). Composite action files
// (kind "action") and files the lockfile does not own keep gha-fix's output whole. A line-count change cannot be
// merged line-by-line: keep the original and warn.
const REUSABLE_USES_RE = /^\s*(?:-\s+)?uses:\s*["']?[^\s"'#]*\/\.github\/workflows\/[^\s"'#]*/;
export interface Merge { content: string; kept: number; dropped: number; warning?: string }
export function mergePins(original: string, pinned: string, lockfileOn: boolean, kind: "workflow" | "action" = "workflow"): Merge {
  if (!lockfileOn || kind === "action") return { content: pinned, kept: pinned === original ? 0 : 1, dropped: 0 };
  const a = original.split("\n");
  const b = pinned.split("\n");
  if (a.length !== b.length) {
    return { content: original, kept: 0, dropped: 0, warning: `gha-fix changed the line count (${a.length} → ${b.length}); kept the original file` };
  }
  let kept = 0;
  let dropped = 0;
  const out = a.map((line, i) => {
    if (line === b[i]) return line;
    if (REUSABLE_USES_RE.test(b[i])) { kept++; return b[i]; }
    dropped++;
    return line;
  });
  return { content: out.join("\n"), kept, dropped };
}

// ── git plumbing ───────────────────────────────────────────────────────────────────────────────────────────────
export interface StatusEntry { code: string; path: string }
// `git status --porcelain=v1 -z -uall`: "XY path\0" (renames/copies carry a second "orig\0").
export function parsePorcelain(z: string): StatusEntry[] {
  const parts = z.split("\0");
  const out: StatusEntry[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p.length < 4) continue;
    const code = p.slice(0, 2);
    out.push({ code, path: p.slice(3) });
    if (code[0] === "R" || code[0] === "C") i++;
  }
  return out;
}

export interface Hunk { file: string; line: number; count: number }
// Hunks of a `git diff -U0` (new-side line numbers; a pure deletion points at the line before it, min 1).
export function parseHunks(diff: string): Hunk[] {
  const out: Hunk[] = [];
  let file = "";
  for (const line of diff.split("\n")) {
    const f = line.match(/^\+\+\+ (?:b\/)?(.+)$/);
    if (f) { file = f[1] === "/dev/null" ? "" : f[1]; continue; }
    const h = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
    if (h && file) out.push({ file, line: Math.max(1, Number(h[1])), count: h[2] === undefined ? 1 : Number(h[2]) });
  }
  return out;
}

export function truncate(s: string, max = 60_000): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n… (truncated: ${s.length - max} more characters — see the diff-file output / re-run locally)`;
}

// A changed path the tools may legitimately produce (anything else is junk and is removed in both modes).
export const isPinnable = (p: string): boolean => isWorkflowFile(p) || isActionFile(p) || p === LOCKFILE_PATH;

// ── summary ────────────────────────────────────────────────────────────────────────────────────────────────────
const ICON: Record<Result, string> = { ok: "✅", findings: "⚠️", error: "❌", skipped: "⏭️" };
export interface Report {
  mode: Mode;
  method: PinMethod;
  lockfile: Result;
  pin: Result;
  lockFiles: string[];
  pinFiles: string[];
  changedFiles: string[];
  diff: string;
  lockOutput: string;
  notes: string[];
  failed: boolean;
}
export function nextStep(r: Report): string {
  if (r.lockfile === "error" || r.pin === "error") return "a tool failed — read the step log; nothing was committed";
  const findings = r.changedFiles.length > 0 || r.lockfile === "findings";
  if (!findings) return "nothing to do — every action is pinned and the lockfile is current";
  if (r.mode === "fix") return "changes left in the working tree — the calling workflow commits them (auto-commit) or you commit them";
  const lock = r.method === "inline" ? "`gh actions-lock --ignore-local-actions --no-narrow`" : "`gh actions-lock --ignore-local-actions`";
  return r.method === "inline"
    ? `run \`mode: fix\` (the reusable's \`auto-commit: true\` does it on same-repo PRs), or locally: \`gha-fix pin --strict-pinning-202508\` then ${lock}, then commit`
    : `run \`mode: fix\` (the reusable's \`auto-commit: true\` does it on same-repo PRs), or locally: \`gha-fix pin\` + ${lock}, then commit`;
}
export function renderSummary(r: Report): string {
  const fl = (xs: string[]) => (xs.length ? xs.map((x) => `\`${x}\``).join("<br>") : "—");
  const md = [
    `## 📌 sha-pinning — ${r.mode} — pin-method \`${r.method}\`${r.failed ? " — ❌ failed" : ""}`, "",
    "| tool | covers | result | files |", "|---|---|---|---|",
    r.method === "inline"
      ? `| 📌 gha-fix | every \`uses:\` → \`@<sha> # ref\` (workflows + \`action.y?ml\`) | ${ICON[r.pin]} ${r.pin} | ${fl(r.pinFiles)} |`
      : `| 📌 gha-fix | reusable-workflow calls + \`action.y?ml\` | ${ICON[r.pin]} ${r.pin} | ${fl(r.pinFiles)} |`,
    r.method === "inline"
      ? `| 🔒 gh-actions-lock \`--no-narrow\` | the inline SHAs + transitive actions of composites → \`actions.lock\` | ${ICON[r.lockfile]} ${r.lockfile} | ${fl(r.lockFiles)} |`
      : `| 🔒 gh-actions-lock | step \`uses:\` → exact tags + \`actions.lock\` (transitive included) | ${ICON[r.lockfile]} ${r.lockfile} | ${fl(r.lockFiles)} |`, "",
    `**Next step:** ${nextStep(r)}`, "",
  ];
  if (r.notes.length) md.push(...r.notes.map((n) => `- ${n}`), "");
  if (r.diff.trim()) md.push("<details open><summary>diff</summary>", "", "```diff", truncate(r.diff).replace(/```/g, "ˋˋˋ"), "```", "", "</details>", "");
  if (r.lockOutput.trim()) md.push("<details><summary>gh-actions-lock output</summary>", "", "```text", truncate(r.lockOutput, 20_000).replace(/```/g, "ˋˋˋ"), "```", "", "</details>", "");
  return md.join("\n");
}

// ── run ────────────────────────────────────────────────────────────────────────────────────────────────────────
export interface Deps { install: typeof installActionsLock } // injectable for the tests (no download)
export default async function run({ core, github, context, exec }: Ctx, deps: Deps = { install: installActionsLock }): Promise<Report> {
  const env = process.env;
  const mode: Mode = (env.MODE || "verify").trim() === "fix" ? "fix" : "verify";
  const ws = env.GITHUB_WORKSPACE || process.cwd();
  const workDir = resolve(ws, env.WORKING_DIRECTORY || ".");
  const workdirRel = relative(ws, workDir).split(sep).join("/");
  const tmp = env.RUNNER_TEMP || "/tmp";
  const lockOn = bool(env.LOCKFILE, true);
  const lockWorkflows = splitList(env.LOCKFILE_WORKFLOWS);
  const ignoreLocal = bool(env.IGNORE_LOCAL_ACTIONS, true);
  const pinOn = bool(env.PIN, true);
  const scope = (env.PIN_SCOPE || "pr-changed-files").trim();
  const strict = bool(env.STRICT_PINNING, true);
  const failOnFindings = bool(env.FAIL_ON_FINDINGS, true);
  const ignoreDirs = ignoreDirsFor(splitList(env.IGNORE_DIRS), env.ACTION_PATH || "", workDir);
  const token = env.LOOKUP_TOKEN || "";
  if (token) core.setSecret(token);
  delete process.env.LOOKUP_TOKEN; // children get it only under the name each tool reads

  let method: PinMethod = "inline";
  const r: Report = { mode, method, lockfile: "skipped", pin: "skipped", lockFiles: [], pinFiles: [], changedFiles: [], diff: "", lockOutput: "", notes: [], failed: false };
  const git = (args: string[], opts: Any = {}) => exec.getExecOutput("git", args, { cwd: workDir, silent: true, ignoreReturnCode: true, ...opts });
  const read = (p: string) => { try { return readFileSync(join(workDir, p), "utf8"); } catch { return null; } };
  const relToWs = (p: string) => (workdirRel && !workdirRel.startsWith("..") ? `${workdirRel}/${p}` : p);

  let before = new Set<string>();
  try {
    if (!existsSync(join(workDir, ".git")) && (await git(["rev-parse", "--git-dir"])).exitCode !== 0) {
      throw new Error(`working-directory ${workDir} is not a git work tree`);
    }
    method = r.method = pinMethod(env.PIN_METHOD, pinOn, lockOn);
    before = new Set(parsePorcelain((await git(["status", "--porcelain=v1", "-z", "-uall"])).stdout).map((e) => e.path));

    // ── 1. gha-fix (reusable calls + action files) ──────────────────────────────────────────────────────────
    if (pinOn) {
      let files: string[] | null = null; // null = whole working directory
      if (scope === "pr-changed-files") {
        const pr = context?.payload?.pull_request;
        if (pr?.number) {
          const { owner, repo } = context.repo;
          const prFiles: PrFile[] = await github.paginate(github.rest.pulls.listFiles, { owner, repo, pull_number: pr.number, per_page: 100 });
          files = scopeToWorkdir(relevantFiles(prFiles), workdirRel === "" ? "." : workdirRel).filter((f) => !isIgnored(f, ignoreDirs));
        } else {
          r.notes.push(`pin-scope \`pr-changed-files\` outside a pull_request event (${context?.eventName || "?"}) — fell back to \`all\``);
        }
      }
      const candidates = files ?? listCandidates(workDir, ignoreDirs);
      if (!candidates.length) {
        r.pin = "skipped";
        r.notes.push("gha-fix: no workflow / action file in scope — skipped");
      } else {
        const snap = new Map<string, string>();
        for (const f of candidates) { const c = read(f); if (c !== null) snap.set(f, c); }
        const configFile = join(tmp, "gha-fix", "gha-fix.yaml");
        mkdirSync(join(tmp, "gha-fix"), { recursive: true });
        writeFileSync(configFile, "# empty on purpose: never read ./gha-fix.yaml from the (PR-controlled) workspace\n");
        const args = pinDockerArgs({
          image: (env.PIN_IMAGE || "").trim(), workDir, configFile,
          uid: process.getuid?.() ?? 1001, gid: process.getgid?.() ?? 127,
          ignoreDirs, ignoreOwners: splitList(env.IGNORE_OWNERS), ignoreRepos: splitList(env.IGNORE_REPOS),
          files: files ?? [], strict,
        });
        const res = await exec.getExecOutput("docker", args, { cwd: workDir, ignoreReturnCode: true, env: toolEnv(process.env, "GITHUB_TOKEN", token) });
        if (res.exitCode !== 0) {
          r.pin = "error";
          r.notes.push(`gha-fix exited ${res.exitCode} — its edits were discarded`);
          for (const [f, c] of snap) if (read(f) !== c) writeFileSync(join(workDir, f), c);
        } else {
          for (const [f, orig] of snap) {
            const now = read(f);
            if (now === null || now === orig) continue;
            const owned = method === "lockfile" && lockOn && isWorkflowFile(f) && (lockWorkflows.length === 0 || lockWorkflows.includes(f));
            const m = mergePins(orig, now, owned, isActionFile(f) ? "action" : "workflow");
            if (m.warning) { core.warning(`${f}: ${m.warning}`); r.notes.push(`\`${f}\`: ${m.warning}`); }
            if (m.dropped) r.notes.push(`\`${f}\`: ${m.dropped} step-level pin(s) left to the lockfile`);
            writeFileSync(join(workDir, f), m.content);
            if (m.content !== orig) r.pinFiles.push(f);
          }
          r.pin = r.pinFiles.length ? "findings" : "ok";
        }
      }
    }

    // ── 2. gh-actions-lock (step uses → actions.lock) ───────────────────────────────────────────────────────
    if (lockOn) {
      const wfDir = join(workDir, ".github", "workflows");
      const snapWf = () => {
        const m = new Map<string, string>();
        try { for (const n of readdirSync(wfDir)) { const p = `.github/workflows/${n}`; const c = read(p); if (c !== null) m.set(p, c); } } catch { /* no dir */ }
        return m;
      };
      const pre = snapWf();
      try {
        const bin = await deps.install((env.ACTIONS_LOCK_VERSION || "v0.5.1").trim(), process.arch, join(tmp, "gh-actions-lock"));
        const args = lockArgs(mode, lockWorkflows, ignoreLocal, method === "inline");
        const res = await exec.getExecOutput(bin, args, { cwd: workDir, ignoreReturnCode: true, env: toolEnv(process.env, "GH_TOKEN", token) });
        r.lockOutput = `$ gh-actions-lock ${args.join(" ")}\n${res.stdout}${res.stderr}`.trim();
        if (mode === "verify") {
          r.lockfile = res.exitCode === 0 ? "ok" : "findings";
          if (res.exitCode !== 0) {
            const lockExists = pre.has(LOCKFILE_PATH);
            core.error(`gh-actions-lock --verify failed (exit ${res.exitCode}): ${lockExists ? "actions.lock is stale or does not match the workflows" : "no actions.lock"} — see the job summary`,
              { file: relToWs(lockExists ? LOCKFILE_PATH : ".github/workflows"), startLine: 1, title: "actions.lock" });
          }
        } else if (res.exitCode !== 0) {
          r.lockfile = "error";
          for (const [f, c] of pre) if (read(f) !== c) writeFileSync(join(workDir, f), c);
        } else {
          const post = snapWf();
          r.lockFiles = [...post.keys()].filter((f) => post.get(f) !== pre.get(f)).sort();
          r.lockfile = r.lockFiles.length ? "findings" : "ok";
        }
      } catch (err) {
        r.lockfile = "error";
        r.notes.push(`gh-actions-lock: ${(err as Error).message}`);
      }
    }

    // ── 3. the diff: what changed vs. before the run ────────────────────────────────────────────────────────
    const after = parsePorcelain((await git(["status", "--porcelain=v1", "-z", "-uall"])).stdout);
    const fresh = after.filter((e) => !before.has(e.path));
    const junk = fresh.filter((e) => !isPinnable(e.path));
    for (const j of junk) {
      r.notes.push(`unexpected change \`${j.path}\` (not a workflow/action file) — reverted`);
      if (j.code === "??") { try { unlinkSync(join(workDir, j.path)); } catch { /* gone */ } } else await git(["checkout", "--", j.path]);
    }
    const kept = fresh.filter((e) => isPinnable(e.path));
    const untracked = kept.filter((e) => e.code === "??").map((e) => e.path);
    const tracked = kept.filter((e) => e.code !== "??").map((e) => e.path);
    r.changedFiles = kept.map((e) => e.path).sort();
    if (mode === "verify" && r.lockfile === "findings" && !r.lockFiles.length) r.lockFiles = lockWorkflows.length ? lockWorkflows : [LOCKFILE_PATH];
    if (r.changedFiles.length) {
      if (untracked.length) await git(["add", "--intent-to-add", "--", ...untracked]);
      // A `git apply --index`-able patch (the reusable publishes it; the commit composite applies it): fixed prefixes, no
      // external diff / renames / colour from the user config, binary-safe.
      r.diff = (await git(["diff", "--no-color", "--no-ext-diff", "--no-renames", "--binary", "--src-prefix=a/", "--dst-prefix=b/", "--", ...r.changedFiles])).stdout;
      const u0 = (await git(["diff", "--no-color", "-U0", "--", ...r.changedFiles])).stdout;
      if (untracked.length) await git(["reset", "-q", "--", ...untracked]);
      const diffFile = join(tmp, `sha-pinning-${mode}.diff`);
      writeFileSync(diffFile, r.diff);
      core.setOutput("diff-file", diffFile);
      if (mode === "verify") {
        for (const h of parseHunks(u0)) {
          core.error(`not pinned / not locked — \`mode: fix\` rewrites ${h.count > 1 ? `these ${h.count} lines` : "this line"} (see the job summary diff)`,
            { file: relToWs(h.file), startLine: h.line, title: "sha-pinning" });
        }
        // RESTORE: verify never leaves edits behind.
        for (const u of untracked) { try { unlinkSync(join(workDir, u)); } catch { /* gone */ } }
        if (tracked.length) await git(["checkout", "--", ...tracked]);
      }
    } else {
      core.setOutput("diff-file", "");
    }
  } catch (err) {
    r.notes.push(`error: ${(err as Error).message}`);
    if (r.pin !== "error" && r.lockfile !== "error") { if (pinOn) r.pin = "error"; else r.lockfile = "error"; }
  } finally {
    const findings = r.changedFiles.length > 0 || r.lockfile === "findings";
    const errored = r.pin === "error" || r.lockfile === "error";
    r.failed = errored || (mode === "verify" && findings && failOnFindings);
    core.setOutput("changed", findings ? "true" : "false");
    core.setOutput("changed-files", r.changedFiles.join(","));
    core.setOutput("lockfile-result", r.lockfile);
    core.setOutput("pin-result", r.pin);
    core.setOutput("pin-method", r.method);
    await core.summary.addRaw(renderSummary(r), true).write();
    if (errored) core.setFailed(`sha-pinning: ${r.notes.filter((n) => /error|exited|gh-actions-lock:/.test(n)).join("; ") || "a tool failed"}`);
    else if (r.failed) core.setFailed(`sha-pinning: ${r.changedFiles.length} file(s) not pinned / not locked${r.lockfile === "findings" ? " (actions.lock verify failed)" : ""} — see the job summary`);
  }
  return r;
}
