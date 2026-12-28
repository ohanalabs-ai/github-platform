// 🧭 vault-transit-sign.yaml's plan job — decide whether THIS run signs, in which signer mode, with which key.
// Pure `planSign` (tested) + `run` (env → outputs + a run summary on every path). Runs before any tailnet join,
// Vault login or registry login.
//
//   pull_request / pull_request_target  → sign=false, a summary, NOT a failure (the push build of the merge signs)
//   mode cosign | blob | digest         → the CI key (<owner>-ci-images unless transit-key says otherwise); a
//                                         `*-manual-sign` key is refused here (Review Focus 1: the manual key is
//                                         reached only through mode manual, after the provenance check)
//   mode manual                         → workflow_dispatch only; signs as manual-sign-as (cosign | blob) with
//                                         <owner>-manual-sign ONLY, after the provenance check (provenance.ts,
//                                         run by the signer in the same Vault login); signer-workflows ⊆ builders
//
// env: EVENT_NAME, MODE, OWNER, TRANSIT_KEY, MANUAL_SIGN_AS, PROVENANCE, SIGNER_WORKFLOWS, SUBJECT
// outputs: sign (true|false), reason, signer-mode, transit-key, manual (true|false)

import { signerWorkflows } from "./policy.ts";

export interface PlanInput {
  event: string;
  mode: string;
  owner: string;
  transitKey: string; // input; "" = the default for the mode
  manualSignAs: string; // cosign | blob
  provenance: string; // cosign | github (mode manual)
  signerWorkflows?: string; // mode manual: a subset of BUILDER_WORKFLOWS ("" = all)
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
    const k = key || `${owner}-ci-images`;
    if (/-manual-sign$/.test(k)) throw new Error(`${k} is the manual-sign key: it is reachable only through mode manual, after the provenance check`);
    plan = { sign: true, reason: "", signerMode: mode, transitKey: k, manual: false };
  } else throw new Error(`mode must be cosign | blob | digest | manual (got ${JSON.stringify(mode)})`);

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
    p = planSign({ event: env.EVENT_NAME || "", mode: env.MODE || "", owner: env.OWNER || "", transitKey: env.TRANSIT_KEY || "", manualSignAs: env.MANUAL_SIGN_AS || "", provenance: env.PROVENANCE || "", signerWorkflows: env.SIGNER_WORKFLOWS || "" });
    core.setOutput("sign", String(p.sign));
    core.setOutput("reason", p.reason);
    core.setOutput("signer-mode", p.signerMode);
    core.setOutput("transit-key", p.transitKey);
    core.setOutput("manual", String(p.manual));
  } catch (e) {
    error = (e as Error).message;
    core.setOutput("sign", "false");
  }
  const subject = (env.SUBJECT || "").replace(/\|/g, "\\|");
  const md = [
    `## 🧭 vault-transit-sign plan — ${error ? "❌ invalid" : p!.sign ? "✍️ will sign" : "⏭️ not signing"}`, "",
    "| | |", "|---|---|",
    `| subject | \`${subject || "—"}\` |`,
    `| mode | \`${env.MODE || "—"}\`${p ? ` → signer \`${p.signerMode}\`` : ""} |`,
    `| key | ${p ? `\`${p.transitKey}\`` : "—"} |`,
    `| event | \`${env.EVENT_NAME || "—"}\` |`,
    `| why | ${(error || p!.reason).replace(/\|/g, "\\|")} |`, "",
  ].join("\n");
  await core.summary.addRaw(md, true).write();
  if (error) core.setFailed(error);
  else if (!p!.sign) core.notice(`not signing: ${p!.reason}`);
}
