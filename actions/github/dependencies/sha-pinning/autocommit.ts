// 🩹 autocommit — the `fix` job of .github/workflows/github-pr-sha-pinning.yaml (INTEGRATE-269). Two steps:
//
//   STEP=guard  before the tools run: the checked-out branch head must still be the PR head the verify job saw
//               (`pull_request.head.sha`) — if the branch moved, stop (a newer run will verify the newer commit).
//   STEP=push   after the composite ran `mode: fix` with the READ token and the App write token was minted: commit
//               exactly the files the composite reported (`changed-files`) as github-actions[bot] and push them to
//               `refs/heads/<head.ref>` (no force). The token travels only in the env of the push (git's
//               GIT_CONFIG_COUNT/KEY/VALUE → an http.extraheader), never on argv and never in a file. When the token
//               is missing (Vault / App record unavailable) nothing is pushed and the job fails with the reason.
//
// env: STEP, EXPECTED_SHA, HEAD_REF, CHANGED_FILES, APP_TOKEN, JOIN_OUTCOME, VAULT_OUTCOME, APP_OUTCOME, FIX_CHANGED.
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

export const pushArgs = (ref: string): string[] => ["push", "origin", `HEAD:refs/heads/${ref}`];

// The auth for ONE git process, via env: http.https://github.com/.extraheader = AUTHORIZATION: basic b64(x-access-token:T).
export function pushEnv(token: string): Record<string, string> {
  const b64 = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
  return { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader", GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${b64}` };
}

export const botEnv = (): Record<string, string> => ({
  GIT_AUTHOR_NAME: BOT_NAME, GIT_AUTHOR_EMAIL: BOT_EMAIL, GIT_COMMITTER_NAME: BOT_NAME, GIT_COMMITTER_EMAIL: BOT_EMAIL,
});

// Only the files the composite is allowed to produce (it already filters; this is the second fence).
export function commitFiles(list: string): string[] {
  return (list || "").split(",").map((s) => s.trim()).filter(Boolean)
    .filter((p) => !p.startsWith("-") && !p.startsWith("/") && !p.split("/").includes("..")
      && (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(p) || /(^|\/)action\.ya?ml$/.test(p) || p === ".github/workflows/actions.lock"));
}

export function unavailableReason(o: { join?: string; vault?: string; app?: string; token?: string }): string {
  if (o.join === "failure") return "the tailnet join failed (Vault is tailnet-only) — check the Tailscale federated identity inputs";
  if (o.vault && o.vault !== "success") return `Vault login / the App record read ${o.vault} — the Vault role or the record at app-secret-path is missing`;
  if (o.app && o.app !== "success") return `the GitHub App token could not be minted (${o.app}) — check the App id/key in Vault and that the App is installed on this repo`;
  if (!o.token) return "no App write token";
  return "";
}

export function renderSummary(title: string, rows: [string, string][]): string {
  return [`## 🩹 sha-pinning auto-commit — ${title}`, "", "| | |", "|---|---|", ...rows.map(([k, v]) => `| ${k} | ${v} |`), ""].join("\n");
}

export default async function run({ core, exec }: Ctx): Promise<string> {
  const env = process.env;
  const step = (env.STEP || "").trim();
  const ref = (env.HEAD_REF || "").trim();
  const git = (args: string[], extra: Record<string, string> = {}) =>
    exec.getExecOutput("git", args, { ignoreReturnCode: true, silent: false, env: { ...process.env, ...extra } });
  const rows: [string, string][] = [["branch", ref ? `\`${ref}\`` : "—"]];
  let title = "";
  let fail = "";
  try {
    if (step === "guard") {
      const head = (await git(["rev-parse", "HEAD"])).stdout.trim();
      const expected = (env.EXPECTED_SHA || "").trim();
      rows.push(["checked-out HEAD", `\`${head || "?"}\``], ["PR head (event)", `\`${expected || "?"}\``]);
      if (!head || head !== expected) { title = "⏹️ branch moved — stopped"; fail = `the branch moved (HEAD ${head} != pull_request.head.sha ${expected}); a newer run verifies the newer commit`; }
      else title = "✅ HEAD is the PR head";
      return title;
    }
    if (step !== "push") throw new Error(`unknown STEP '${step}'`);
    const files = commitFiles(env.CHANGED_FILES || "");
    rows.push(["files", files.length ? files.map((f) => `\`${f}\``).join("<br>") : "—"]);
    const token = env.APP_TOKEN || "";
    if (token) { core.setSecret(token); core.setSecret(Buffer.from(`x-access-token:${token}`, "utf8").toString("base64")); }
    delete process.env.APP_TOKEN;
    const reason = unavailableReason({ join: env.JOIN_OUTCOME, vault: env.VAULT_OUTCOME, app: env.APP_OUTCOME, token });
    if (reason) { title = "❌ auto-commit unavailable"; fail = `auto-commit unavailable: ${reason}`; rows.push(["reason", fail]); return title; }
    if (!validRef(ref)) throw new Error(`refusing to push to an unusual branch name '${ref}'`);
    if (!files.length) { title = "⏭️ nothing to commit"; return title; }
    let r = await git(["add", "--", ...files]);
    if (r.exitCode !== 0) throw new Error(`git add failed: ${r.stderr.trim()}`);
    r = await git(["commit", "-m", COMMIT_MESSAGE, "--", ...files], botEnv());
    if (r.exitCode !== 0) throw new Error(`git commit failed: ${(r.stderr || r.stdout).trim()}`);
    const sha = (await git(["rev-parse", "HEAD"])).stdout.trim();
    r = await git(pushArgs(ref), pushEnv(token));
    if (r.exitCode !== 0) throw new Error(`git push failed (no force; the branch may have moved): ${r.stderr.trim()}`);
    rows.push(["commit", `\`${sha}\` — ${COMMIT_MESSAGE}`]);
    core.setOutput("commit", sha);
    title = "✅ pushed";
    return title;
  } catch (err) {
    title = "❌ failed";
    fail = (err as Error).message;
    rows.push(["error", fail]);
    return title;
  } finally {
    await core.summary.addRaw(renderSummary(title || step, rows), true).write();
    if (fail) core.setFailed(fail);
  }
}
