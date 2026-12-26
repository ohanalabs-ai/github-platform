// 📤 helm chart push — publishes the packaged chart to the OCI registry with the pinned helm:
//   helm registry login (password on stdin, never argv) → [release only: refuse to overwrite an existing version]
//   → helm push → helm pull of the SAME version into an empty directory, whose sha256 must equal the packaged
//   .tgz's (the registry serves exactly what was linted and rendered).
//
// env: TGZ, TGZ_SHA256, CHART_NAME, CHART_VERSION, CHART_REPOSITORY (oci://…), MODE, REGISTRY, REGISTRY_USER,
//      REGISTRY_TOKEN
// outputs: digest (sha256:…), chart-ref (oci://…/<chart>:<tag>), image-base (<registry>/…/<chart>),
//          subject (<image-base>@<digest>)
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { chartImageBase, ociTag, parsePushOutput } from "./lib.ts";
import type { Ctx } from "./types.ts";

export default async function run({ core, exec }: Ctx): Promise<void> {
  const e = process.env;
  const md: string[] = ["## 📤 Helm chart — push", ""];
  try {
    const { TGZ: tgz = "", TGZ_SHA256: want = "", CHART_NAME: name = "", CHART_VERSION: version = "", CHART_REPOSITORY: repository = "" } = e;
    if (!tgz || !want || !name || !version || !repository.startsWith("oci://")) {
      throw new Error("TGZ, TGZ_SHA256, CHART_NAME, CHART_VERSION and an oci:// CHART_REPOSITORY are required");
    }
    const token = e.REGISTRY_TOKEN || "";
    if (token) {
      core.setSecret(token);
      await exec.exec("helm", ["registry", "login", e.REGISTRY || "ghcr.io", "--username", e.REGISTRY_USER || "github-actions", "--password-stdin"],
        { input: Buffer.from(token, "utf8") });
    }
    const chartUrl = `${repository}/${name}`;
    if (e.MODE === "release") {
      const show = await exec.getExecOutput("helm", ["show", "chart", chartUrl, "--version", version], { silent: true, ignoreReturnCode: true });
      if (show.exitCode === 0) throw new Error(`${chartUrl}:${ociTag(version)} already exists — a released chart version is immutable; bump Chart.yaml`);
    }
    const push = await exec.getExecOutput("helm", ["push", tgz, repository]);
    const { digest } = parsePushOutput(`${push.stdout}\n${push.stderr}`);

    const dir = mkdtempSync(join(e.RUNNER_TEMP || "/tmp", "helm-pull-"));
    await exec.exec("helm", ["pull", chartUrl, "--version", version, "--destination", dir]);
    const got = createHash("sha256").update(readFileSync(join(dir, `${name}-${version}.tgz`))).digest("hex");
    if (got !== want) throw new Error(`round trip: the registry serves a .tgz with sha256 ${got}, the packaged one is ${want}`);

    const base = chartImageBase(repository, name);
    const ref = `oci://${base}:${ociTag(version)}`;
    core.setOutput("digest", digest);
    core.setOutput("chart-ref", ref);
    core.setOutput("image-base", base);
    core.setOutput("subject", `${base}@${digest}`);
    md.push("| Property | Value |", "|---|---|", `| Chart | \`${ref}\` |`, `| Digest | \`${digest}\` |`,
      `| Round trip | \`helm pull\` sha256 \`${got}\` = packaged ✅ |`, "");
  } catch (err) {
    md.push(`❌ ${(err as Error).message}`, "");
    core.setFailed((err as Error).message);
  } finally {
    await core.summary.addRaw(md.join("\n"), true).write();
  }
}
