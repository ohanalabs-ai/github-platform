// Trivy on the SBOM, plus the scanner's own version (and the vulnerability DB's) for the report and the
// vuln attestation. The version capture never fails the scan: no file → the report says "unknown".
import { writeFileSync } from "node:fs";
import type { Ctx } from "./types.ts";

export default async function run({ core, exec }: Ctx): Promise<void> {
  const startedOn = new Date().toISOString();
  await exec.exec("trivy", ["sbom", "--quiet", "--format", "json", "--output", "trivy.json", "--scanners", "vuln", "sbom.spdx.json"]);
  writeFileSync("scan-times.json", JSON.stringify({ scanStartedOn: startedOn, scanFinishedOn: new Date().toISOString() }));
  // after the scan: the DB has been downloaded by now, so `trivy version` can report it
  try {
    const v = await exec.getExecOutput("trivy", ["version", "--format", "json"], { silent: true, ignoreReturnCode: true });
    if (v.exitCode === 0 && v.stdout.trim()) writeFileSync("trivy-version.json", v.stdout);
    else core.notice("trivy version --format json gave no output — the report shows the versions as unknown");
  } catch {
    core.notice("could not run trivy version — the report shows the versions as unknown");
  }
}
