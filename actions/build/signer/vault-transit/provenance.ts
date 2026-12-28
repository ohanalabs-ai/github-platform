// 🧾 mode manual's gate (owner decision 3): sign on demand ONLY an artifact that carries OUR builder's provenance.
// A library, called by sign.ts inside the same Vault login, after the login and BEFORE anything is signed:
//
//   PROVENANCE=cosign  an image: `cosign verify-attestation --key <CI key PEM> --type slsaprovenance1
//                      --policy <the org's approved-build CUE>` — the same check as admission. The CI key's PEM is
//                      READ FROM VAULT (transit/keys/<owner>-ci-images, latest version), never a caller input, and
//                      never the manual key.
//   PROVENANCE=github  an image or a file with a GitHub artifact attestation: `gh attestation verify <subject>
//                      --owner <org> --signer-workflow <builder reusable>` (GH_TOKEN in that exec's env only)
//
// The builder must be one of policy.ts BUILDER_WORKFLOWS (a caller may narrow the list, never widen it); each
// allowed builder is tried in turn and the first match wins. The Vault token is never in these execs' env.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { admissionCue } from "../../../docker/attest/policy.ts";
import { verifyFlags, type Tlog } from "./policy.ts";
import type { Core, Exec } from "./sign.ts";

export function cosignProvenanceArgs(subject: string, pubFile: string, cueFile: string, major: number, tlog: Tlog): string[] {
  return ["verify-attestation", "--key", pubFile, ...verifyFlags({ major, tlog }), "--type", "slsaprovenance1", "--policy", cueFile, subject];
}

export function ghProvenanceArgs(subject: string, signerMode: string, org: string, signerWorkflow: string): string[] {
  return ["attestation", "verify", signerMode === "cosign" ? `oci://${subject}` : subject, "--owner", org, "--signer-workflow", signerWorkflow];
}

export interface ProvenanceInput {
  kind: string; // cosign | github
  subject: string; // image ref@sha256 (signer mode cosign) | file path (blob)
  signerMode: string; // cosign | blob
  org: string;
  workflows: string[]; // already validated against BUILDER_WORKFLOWS
  ciPem: string; // transit/keys/<owner>-ci-images latest PEM (cosign)
  major: number; // cosign major version
  tmp: string;
  /** the no-token child env (cosignEnv(env, null, …)) */
  baseEnv: Record<string, string>;
  ghToken: string;
}

/** Returns the builder workflow whose provenance verified; throws when none did. */
export async function verifyProvenance(core: Core, exec: Exec, i: ProvenanceInput): Promise<string> {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(i.org)) throw new Error(`invalid org ${JSON.stringify(i.org)}`);
  if (!i.workflows.length) throw new Error("no builder workflow to verify provenance against");
  if (i.kind !== "cosign" && i.kind !== "github") throw new Error(`provenance must be cosign | github (got ${JSON.stringify(i.kind)})`);
  if (i.kind === "cosign") {
    if (i.signerMode !== "cosign") throw new Error("provenance cosign verifies an image attestation: use manual-sign-as cosign");
    if (!i.ciPem) throw new Error("the CI key has no public key in Vault — cannot verify provenance");
    if (!(i.major >= 2)) throw new Error("cosign version unknown — refusing to verify provenance with a guessed flag set");
  }
  let pubFile = "";
  if (i.kind === "cosign") {
    pubFile = join(i.tmp, "ci-key.pub");
    writeFileSync(pubFile, i.ciPem);
  }
  let last = "";
  for (const [n, wf] of i.workflows.entries()) {
    let o: { exitCode: number; stdout: string; stderr: string };
    if (i.kind === "cosign") {
      const cueFile = join(i.tmp, `approved-build-${n}.cue`);
      writeFileSync(cueFile, admissionCue({ org: i.org, signerWorkflow: wf }));
      // tlog none for the check: the CI key is the trust anchor; a tlog entry, when present, is not required
      o = await exec.getExecOutput("cosign", cosignProvenanceArgs(i.subject, pubFile, cueFile, i.major, "none"), { env: i.baseEnv, ignoreReturnCode: true, silent: true });
    } else {
      o = await exec.getExecOutput("gh", ghProvenanceArgs(i.subject, i.signerMode, i.org, wf), { env: { ...i.baseEnv, GH_TOKEN: i.ghToken }, ignoreReturnCode: true, silent: true });
    }
    if (o.exitCode === 0) {
      core.info(`🧾 ${i.subject}: provenance from ${wf} verified (${i.kind})`);
      return wf;
    }
    last = (o.stderr || "").trim().split("\n").slice(-3).join(" ").slice(0, 400);
  }
  // stderr goes to the (masked) log only, never into the summary
  core.warning(`provenance check: ${last}`);
  throw new Error(`refused: ${i.subject} does not carry the provenance (${i.kind}) of an allowed builder (${i.workflows.join(", ")}) — refusing to sign it on demand`);
}
