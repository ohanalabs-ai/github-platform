// 🧭 helm chart vars — the mode, the version and the OCI names one run of helm-chart-cicd.yaml publishes (the
// schemes are lib.ts's). Also the first gate: a non-SemVer Chart.yaml version, a tag that does not match it, or
// a bad namespace fails here, before anything is downloaded, packaged or pushed.
//
// env: CHART_PATH, REGISTRY, NAMESPACE ("" = <owner>/charts), RELEASE_TAG_PREFIX (default "v")
// outputs: mode, chart_name, chart_base_version, app_version, has_dependencies, chart_version, oci_tag,
//          namespace, chart_repository (oci://…), chart_image_base (<registry>/…/<chart>), chart_ref (oci://…:<tag>),
//          pr, sha, ref_name, package_owner, package_name (the GitHub package; delete mode: the PR package to delete)
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { chartImageBase, chartPackage, chartRepository, chartVersionFor, modeFor, namespaceFor, ociTag, parseChartYaml, prPackage } from "./lib.ts";
import type { Ctx } from "./types.ts";

export default async function run({ core, context }: Ctx): Promise<void> {
  const e = process.env;
  const out: Record<string, string> = {};
  const md: string[] = ["## 🧭 Helm chart — version and names", ""];
  try {
    const mode = modeFor(context.eventName, String(context.payload?.action || ""), e.GITHUB_REF_TYPE || "");
    if (!mode) throw new Error(`event '${context.eventName}' (ref type '${e.GITHUB_REF_TYPE}') publishes no chart`);
    const chartPath = e.CHART_PATH || "";
    const chartYaml = join(chartPath, "Chart.yaml");
    if (!chartPath || !existsSync(chartYaml)) throw new Error(`chart-path '${chartPath}' has no Chart.yaml`);
    const meta = parseChartYaml(readFileSync(chartYaml, "utf8"));
    if (meta.apiVersion !== "v2") throw new Error(`${chartYaml}: apiVersion '${meta.apiVersion}' — only Helm 3 charts (apiVersion: v2) can be pushed to OCI`);
    const registry = e.REGISTRY || "ghcr.io";
    const namespace = namespaceFor(e.NAMESPACE || "", context.repo.owner);
    const prNumber = context.payload?.pull_request?.number ? Number(context.payload.pull_request.number) : 0;
    // On pull_request GITHUB_SHA is the test MERGE commit (what was packaged); the PR head is in the comment.
    const sha = e.GITHUB_SHA || context.sha;
    const refName = mode === "pr" || mode === "delete" ? String(context.payload.pull_request.head.ref || "") : e.GITHUB_REF_NAME || "";
    Object.assign(out, { mode, chart_name: meta.name, chart_base_version: meta.version, app_version: meta.appVersion,
      has_dependencies: String(meta.hasDependencies), namespace, pr: prNumber ? String(prNumber) : "", sha, ref_name: refName });

    if (mode === "delete") {
      const pkg = prPackage(namespace, meta.name, prNumber);
      Object.assign(out, { package_owner: pkg.owner, package_name: pkg.name });
      md.push(`PR #${prNumber} closed: its chart package \`${pkg.owner}/${pkg.name}\` is deleted.`, "");
    } else {
      const version = chartVersionFor({ mode, base: meta.version, sha, pr: prNumber, branch: refName, tag: refName,
        tagPrefix: e.RELEASE_TAG_PREFIX ?? "v" });
      const repository = chartRepository(registry, namespace, mode === "pr" ? prNumber : undefined);
      const base = chartImageBase(repository, meta.name);
      Object.assign(out, { chart_version: version, oci_tag: ociTag(version), chart_repository: repository,
        chart_image_base: base, chart_ref: `oci://${base}:${ociTag(version)}` });
      const pkg = chartPackage(namespace, meta.name, mode === "pr" ? prNumber : undefined);
      Object.assign(out, { package_owner: pkg.owner, package_name: pkg.name });
      md.push("| Property | Value |", "|---|---|", `| Build | ${mode} |`, `| Chart | \`${meta.name}\` (\`${chartPath}\`) |`,
        `| Chart.yaml version | \`${meta.version}\` (appVersion \`${meta.appVersion || "—"}\`) |`,
        `| Published version | \`${version}\` |`, `| Chart reference | \`${out.chart_ref}\` |`, `| Commit | \`${sha}\` |`, "");
    }
    for (const [k, v] of Object.entries(out)) core.setOutput(k, v);
  } catch (err) {
    md.push(`❌ ${(err as Error).message}`, "");
    core.setFailed((err as Error).message);
  } finally {
    await core.summary.addRaw(md.join("\n"), true).write();
  }
}
