// 🧭 vault-transit-sign.yaml's plan job — decide whether THIS run signs, in which signer mode, with which key.
// Pure `planSign` (tested) + `run` (env → outputs + a run summary on every path). Runs before any tailnet join,
// Vault login or registry login.
//
//   pull_request / pull_request_target  → sign=false, a summary, NOT a failure (the push build of the merge signs)
//   mode cosign | blob | digest         → <owner>-ci-images (default) or <owner>-mirror-images — an allow-list
//                                         (policy.ts decideKey); a `*-manual-sign` or any other key is refused
//                                         (Review Focus 1: the manual key only through mode manual)
//   mode manual                         → workflow_dispatch only; signs as manual-sign-as (cosign | blob) with
//                                         <owner>-manual-sign ONLY, after the provenance check (provenance.ts,
//                                         run by the signer in the same Vault login); signer-workflows ⊆ builders
//
// env: EVENT_NAME, MODE, OWNER, TRANSIT_KEY, MANUAL_SIGN_AS, PROVENANCE, SIGNER_WORKFLOWS, REGISTRY, SUBJECT
// Also refused here: a registry outside REGISTRIES (cosign), a blob subject that escapes the artifact dir.
// outputs: sign (true|false), reason, signer-mode, transit-key, manual (true|false)

import { ciKey, decideKey, signerWorkflows } from "./policy.ts";

export interface PlanInput {
  event: string;
  mode: string;
  owner: string;
  transitKey: string; // input; "" = the default for the mode
  manualSignAs: string; // cosign | blob
  provenance: string; // cosign | github (mode manual)
  signerWorkflows?: string; // mode manual: a subset of BUILDER_WORKFLOWS ("" = all)
  registry?: string; // cosign signer modes: logged in to with GITHUB_TOKEN → an allow-list
  subject?: string; // blob signer modes: a path INSIDE the downloaded artifact
}

/** The registries the reusable logs in to with the job's GITHUB_TOKEN (a typo or a hostile host would get it). */
export const REGISTRIES = ["ghcr.io"];

/** blob subject: relative to $RUNNER_TEMP/subject, no `..` segment, not absolute, not a flag. */
export function blobSubjectProblem(subject: string): string {
  const s = (subject || "").trim();
  if (!s) return "subject (a path inside artifact-name) is required for a blob";
  if (s.startsWith("/") || s.startsWith("\\") || /^[A-Za-z]:/.test(s)) return `subject ${JSON.stringify(s)} must be relative to the downloaded artifact, not absolute`;
  if (s.split(/[\\/]/).includes("..")) return `subject ${JSON.stringify(s)} must not contain a '..' segment`;
  if (s.startsWith("-")) return `subject ${JSON.stringify(s)} must not start with '-'`;
  return "";
}
export interface Plan { sign: boolean; reason: string; signerMode: string; transitKey: string; manual: boolean }

const KEY = /^[A-Za-z0-9._-]+$/;

/** Throws on a configuration error (the run fails); returns sign=false for a run that must simply not sign. */
export function planSign(i: PlanInput): Plan {
  const owner = (i.owner || "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(owner)) throw new Error(`invalid owner ${JSON.stringify(i.owner)}`);
  const mode = (i.mode || "").trim();
  const key = (i.transitKey || "").trim();
  if (key && !KEY.test(key)) throw new Error(`invalid transit-key ${JSON.stringify(key)}`);
  const manualKey = `${owner}-manual-sign`;
  const skip = (reason: string, signerMode: string, transitKey: string, manual: boolean): Plan => ({ sign: false, reason, signerMode, transitKey, manual });

  let plan: Plan;
  if (mode === "manual") {
    const as = (i.manualSignAs || "cosign").trim();
    if (as !== "cosign" && as !== "blob") throw new Error(`manual-sign-as must be cosign | blob (got ${JSON.stringify(as)})`);
    const prov = (i.provenance || "").trim();
    if (prov !== "cosign" && prov !== "github") throw new Error(`mode manual needs provenance: cosign | github (got ${JSON.stringify(prov)})`);
    if (prov === "cosign" && as !== "cosign") throw new Error("provenance cosign verifies an image attestation: use manual-sign-as cosign, or provenance github for a file");
    signerWorkflows(i.signerWorkflows || ""); // throws on a builder outside the allow-list
    if (key && key !== manualKey) throw new Error(`mode manual signs with ${manualKey} only (got transit-key ${key})`);
    plan = { sign: true, reason: "", signerMode: as, transitKey: manualKey, manual: true };
  } else if (mode === "cosign" || mode === "blob" || mode === "digest") {
    const k = key || ciKey(owner);
    const kd = decideKey({ owner, key: k, manual: false });
    if (!kd.ok) throw new Error(kd.reason);
    plan = { sign: true, reason: "", signerMode: mode, transitKey: k, manual: false };
  } else throw new Error(`mode must be cosign | blob | digest | manual (got ${JSON.stringify(mode)})`);

  if (plan.signerMode === "cosign") {
    const reg = (i.registry ?? "ghcr.io").trim();
    if (!REGISTRIES.includes(reg)) throw new Error(`registry ${JSON.stringify(reg)} is not allowed (${REGISTRIES.join(", ")}): the job's GITHUB_TOKEN is sent to it`);
  }
  if (plan.signerMode === "blob") {
    const bp = blobSubjectProblem(i.subject ?? "");
    if (bp) throw new Error(bp);
  }

  const event = (i.event || "").trim();
  if (event === "pull_request" || event === "pull_request_target")
    return skip(`${event} runs never sign (untrusted code); the push build of the merge signs`, plan.signerMode, plan.transitKey, plan.manual);
  if (plan.manual && event !== "workflow_dispatch") throw new Error(`mode manual is dispatched by hand (workflow_dispatch), not ${event || "(no event)"}`);
  return { ...plan, reason: `${event}: ${plan.manual ? `manual sign (${plan.signerMode}) after the provenance check` : plan.signerMode}` };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Ctx = { core: any };

export default async function run({ core }: Ctx): Promise<void> {
  const env = process.env;
  let p: Plan | null = null;
  let error = "";
  try {
    p = planSign({ event: env.EVENT_NAME || "", mode: env.MODE || "", owner: env.OWNER || "", transitKey: env.TRANSIT_KEY || "", manualSignAs: env.MANUAL_SIGN_AS || "", provenance: env.PROVENANCE || "", signerWorkflows: env.SIGNER_WORKFLOWS || "", registry: env.REGISTRY ?? "ghcr.io", subject: env.SUBJECT || "" });
    core.setOutput("sign", String(p.sign));
    core.setOutput("reason", p.reason);
    core.setOutput("signer-mode", p.signerMode);
    core.setOutput("transit-key", p.transitKey);
    core.setOutput("manual", String(p.manual));
  } catch (e) {
    error = (e as Error).message;
    core.setOutput("sign", "false");
  }
  const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/`/g, "'");
  const subject = esc(env.SUBJECT || "");
  const md = [
    `## 🧭 vault-transit-sign plan — ${error ? "❌ invalid" : p!.sign ? "✍️ will sign" : "⏭️ not signing"}`, "",
    "| | |", "|---|---|",
    `| subject | \`${subject || "—"}\` |`,
    `| mode | \`${esc(env.MODE || "—")}\`${p ? ` → signer \`${p.signerMode}\`` : ""} |`,
    `| key | ${p ? `\`${p.transitKey}\`` : "—"} |`,
    `| event | \`${esc(env.EVENT_NAME || "—")}\` |`,
    `| why | ${esc(error || p!.reason)} |`, "",
  ].join("\n");
  await core.summary.addRaw(md, true).write();
  if (error) core.setFailed(error);
  else if (!p!.sign) core.notice(`not signing: ${p!.reason}`);
}
