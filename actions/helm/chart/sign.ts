// 🔏 helm chart cosign — attestation-mode `cosign` (EXPLICIT opt-in; writes the repo/workflow/digest to the
// PUBLIC Rekor log): keyless `cosign sign` + `cosign attest --type slsaprovenance1` on the chart's digest, with
// this reusable's OIDC identity. The predicate is actions/oci/lib.ts slsaPredicate — the same document
// docker-multiarch-cicd.yaml and oci-build-cicd.yaml write. No SBOM: a chart is templates, not software.
//
// env: SUBJECT (<registry>/…/<chart>@<digest>), BUILD_TYPE (the reusable's URL), COSIGN_YES=true
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { slsaPredicate } from "../../oci/lib.ts";
import type { Ctx } from "./types.ts";

export default async function run({ core, exec }: Ctx): Promise<void> {
  const e = process.env;
  const subject = e.SUBJECT || "";
  const md = ["### 🔏 cosign keyless provenance (chart)", ""];
  try {
    if (!/@sha256:[0-9a-f]{64}$/.test(subject)) throw new Error(`SUBJECT '${subject}' is not digest-pinned`);
    const predicate = slsaPredicate({
      serverUrl: e.GITHUB_SERVER_URL || "https://github.com", repository: e.GITHUB_REPOSITORY || "", ref: e.GITHUB_REF || "",
      sha: e.GITHUB_SHA || "", workflowRef: e.GITHUB_WORKFLOW_REF || "", runId: e.GITHUB_RUN_ID || "",
      runAttempt: e.GITHUB_RUN_ATTEMPT || "", eventName: e.GITHUB_EVENT_NAME || "",
      startedOn: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), buildType: e.BUILD_TYPE || "",
    });
    const file = join(e.RUNNER_TEMP || "/tmp", "helm-chart-slsa-provenance.json");
    writeFileSync(file, JSON.stringify(predicate));
    await exec.exec("cosign", ["sign", subject]);
    await exec.exec("cosign", ["attest", "--type", "slsaprovenance1", "--predicate", file, subject]);
    md.push(`Signed + attested (slsaprovenance1) \`${subject}\` with the OIDC identity of \`${e.GITHUB_WORKFLOW_REF}\`.`);
  } catch (err) {
    md.push(`❌ ${(err as Error).message}`);
    core.setFailed((err as Error).message);
  } finally {
    await core.summary.addRaw(md.join("\n") + "\n", true).write();
  }
}
