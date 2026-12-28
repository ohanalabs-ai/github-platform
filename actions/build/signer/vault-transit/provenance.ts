// 🧾 mode manual's gate (owner decision 3): sign on demand ONLY an artifact that carries OUR builder's provenance.
// Runs before any Vault login, with no Vault token in reach.
//
//   PROVENANCE=cosign  an image: `cosign verify-attestation --key <the PINNED CI key> --type slsaprovenance1
//                      --policy <the org's approved-build CUE>` — the same check as admission, with the CI key
//                      (<org>-ci-images), never the manual key
//   PROVENANCE=github  an image or a file with a GitHub artifact attestation: `gh attestation verify <subject>
//                      --owner <org> --signer-workflow <builder reusable>`
//
// env: PROVENANCE, SUBJECT (image ref@sha256 | file path), SIGNER_MODE (cosign | blob), PROVENANCE_PUBLIC_KEY
//      (cosign: file path or https URL of the CI key's pinned PEM), PROVENANCE_TLOG (none | public; default none),
//      ORG, SIGNER_WORKFLOW, GH_TOKEN (github: for `gh`, given to that exec only), RUNNER_TEMP
// outputs: verified (true|false)
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { admissionCue } from "../../../docker/attest/policy.ts";
import { cosignMajor, verifyFlags, type Tlog } from "./policy.ts";
import { cosignEnv, loadPublicKey, type Ctx, type Deps } from "./sign.ts";

const IMAGE_REF = /^[A-Za-z0-9][A-Za-z0-9._\-/:]*@sha256:[0-9a-f]{64}$/;
const WORKFLOW = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/;

export function cosignProvenanceArgs(subject: string, pubFile: string, cueFile: string, major: number, tlog: Tlog): string[] {
  return ["verify-attestation", "--key", pubFile, ...verifyFlags({ major, tlog }), "--type", "slsaprovenance1", "--policy", cueFile, subject];
}

export function ghProvenanceArgs(subject: string, signerMode: string, org: string, signerWorkflow: string): string[] {
  return ["attestation", "verify", signerMode === "cosign" ? `oci://${subject}` : subject, "--owner", org, "--signer-workflow", signerWorkflow];
}

export default async function run({ core, exec }: Ctx, deps: Deps = {}): Promise<void> {
  const env = process.env;
  const kind = (env.PROVENANCE || "").trim();
  const subject = (env.SUBJECT || "").trim().replace(/^oci:\/\//, "");
  const signerMode = (env.SIGNER_MODE || "cosign").trim();
  const org = (env.ORG || "").trim();
  const signerWorkflow = (env.SIGNER_WORKFLOW || "").trim();
  let verified = false;
  let error = "";
  core.setOutput("verified", "false");
  try {
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(org)) throw new Error(`invalid ORG ${JSON.stringify(org)}`);
    if (!WORKFLOW.test(signerWorkflow)) throw new Error(`signer-workflow must be <owner>/<repo>/.github/workflows/<file>.yaml (got ${JSON.stringify(signerWorkflow)})`);
    if (signerMode === "cosign" && !IMAGE_REF.test(subject)) throw new Error("subject must be an image pinned by digest (<ref>@sha256:<64 hex>)");
    if (!subject || subject.startsWith("-")) throw new Error("subject is empty or starts with '-'");
    const tmp = join(env.RUNNER_TEMP || tmpdir(), "vault-transit-provenance");
    mkdirSync(tmp, { recursive: true });
    let o: { exitCode: number; stdout: string; stderr: string };
    if (kind === "cosign") {
      const tlog = ((env.PROVENANCE_TLOG || "none").trim() || "none") as Tlog;
      if (tlog !== "none" && tlog !== "public") throw new Error("provenance-tlog must be none | public");
      const ref = (env.PROVENANCE_PUBLIC_KEY || "").trim();
      if (!ref) throw new Error("provenance cosign needs provenance-public-key: the PINNED public key of the CI key (<org>-ci-images)");
      const pubFile = join(tmp, "ci-key.pub");
      writeFileSync(pubFile, await loadPublicKey(ref, deps.fetchText));
      const cueFile = join(tmp, "approved-build.cue");
      writeFileSync(cueFile, admissionCue({ org, signerWorkflow }));
      const major = cosignMajor((await exec.getExecOutput("cosign", ["version", "--json"], { silent: true, ignoreReturnCode: true })).stdout);
      if (!(major >= 2)) throw new Error("cosign version unknown — refusing to verify provenance with a guessed flag set");
      o = await exec.getExecOutput("cosign", cosignProvenanceArgs(subject, pubFile, cueFile, major, tlog), { env: cosignEnv(env, null, "", ""), ignoreReturnCode: true, silent: true });
    } else if (kind === "github") {
      const ghEnv: Record<string, string> = { ...cosignEnv(env, null, "", ""), GH_TOKEN: env.GH_TOKEN || "" };
      o = await exec.getExecOutput("gh", ghProvenanceArgs(subject, signerMode, org, signerWorkflow), { env: ghEnv, ignoreReturnCode: true, silent: true });
    } else throw new Error(`provenance must be cosign | github (got ${JSON.stringify(kind)})`);
    verified = o.exitCode === 0;
    if (!verified) {
      core.warning(`provenance check: ${(o.stderr || "").trim().split("\n").slice(-3).join(" ").slice(0, 400)}`);
      throw new Error(`${subject} does not carry ${signerWorkflow}'s provenance (${kind}) — refusing to sign it on demand`);
    }
    core.setOutput("verified", "true");
    core.info(`🧾 ${subject}: provenance from ${signerWorkflow} verified (${kind})`);
  } catch (e) {
    error = (e as Error).message;
  }
  const md = [
    `## 🧾 provenance check (mode manual) — ${verified ? "✅ built by our builder" : "❌ refused"}`, "",
    "| | |", "|---|---|",
    `| subject | \`${subject.replace(/\|/g, "\\|") || "—"}\` |`,
    `| check | \`${kind || "—"}\` against \`${signerWorkflow || "—"}\`${kind === "cosign" ? " with the pinned CI key + the approved-build CUE" : ""} |`,
    ...(error ? [`| why | ${error.replace(/\|/g, "\\|")} |`] : []), "",
  ].join("\n");
  await core.summary.addRaw(md, true).write();
  if (error) core.setFailed(error);
}
