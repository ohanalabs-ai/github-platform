// 📦 helm chart package — lint, package and render the chart with the pinned helm (installed by
// actions/kubernetes/manifest-check/install.ts, version + SHA-256 pinned there):
//   helm dependency build (only when Chart.yaml declares dependencies) → helm lint → helm package --version
//   <the computed version> → helm template of the PACKAGED .tgz (what gets pushed is what was rendered).
// A lint error, a packaging error or a render error fails the step; a render with zero objects fails too.
//
// env: CHART_PATH, CHART_NAME, CHART_VERSION, HAS_DEPENDENCIES, LINT_STRICT ("true"), VALUES_FILES (newline list,
//      repo-relative; used by lint and template), KUBE_VERSION (optional, helm template --kube-version)
// outputs: tgz (path), tgz-sha256 (hex), objects (rendered object count), kinds (comma list)
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Ctx } from "./types.ts";

export function renderedKinds(manifests: string): { objects: number; kinds: string[] } {
  const kinds = [...manifests.matchAll(/^kind:[ \t]*["']?([A-Za-z0-9]+)/gm)].map((m) => m[1]);
  return { objects: kinds.length, kinds: [...new Set(kinds)].sort() };
}

export function valuesArgs(list: string): string[] {
  return (list || "").split(/[\r\n,]+/).map((f) => f.trim()).filter(Boolean).flatMap((f) => ["--values", f]);
}

export default async function run({ core, exec }: Ctx): Promise<void> {
  const e = process.env;
  const md: string[] = ["## 📦 Helm chart — lint, package, render", ""];
  const rows: string[] = [];
  try {
    const path = e.CHART_PATH || "";
    const name = e.CHART_NAME || "";
    const version = e.CHART_VERSION || "";
    if (!path || !name || !version) throw new Error("CHART_PATH, CHART_NAME and CHART_VERSION are required");
    const values = valuesArgs(e.VALUES_FILES || "");
    for (let i = 1; i < values.length; i += 2) if (!existsSync(values[i])) throw new Error(`values file '${values[i]}' does not exist`);
    const hv = (await exec.getExecOutput("helm", ["version", "--short"], { silent: true })).stdout.trim();
    rows.push(`| helm | \`${hv}\` |`);

    if (e.HAS_DEPENDENCIES === "true") {
      await exec.exec("helm", ["dependency", "build", path]);
      rows.push("| dependencies | `helm dependency build` ✅ |");
    }
    const lint = await exec.getExecOutput("helm", ["lint", path, ...(e.LINT_STRICT === "true" ? ["--strict"] : []), ...values],
      { ignoreReturnCode: true });
    rows.push(`| helm lint${e.LINT_STRICT === "true" ? " --strict" : ""} | ${lint.exitCode === 0 ? "✅" : "❌"} |`);
    if (lint.exitCode !== 0) throw new Error(`helm lint failed:\n${lint.stdout}${lint.stderr}`);

    const dest = join(e.RUNNER_TEMP || "/tmp", "helm-chart-package");
    mkdirSync(dest, { recursive: true });
    await exec.exec("helm", ["package", path, "--version", version, "--destination", dest]);
    const tgz = join(dest, `${name}-${version}.tgz`);
    if (!existsSync(tgz)) throw new Error(`helm package left no ${tgz}`);
    const sha = createHash("sha256").update(readFileSync(tgz)).digest("hex");
    rows.push(`| helm package | \`${name}-${version}.tgz\` sha256 \`${sha}\` |`);

    const tpl = await exec.getExecOutput("helm", ["template", name, tgz, ...values,
      ...(e.KUBE_VERSION ? ["--kube-version", e.KUBE_VERSION] : [])], { silent: true, ignoreReturnCode: true });
    if (tpl.exitCode !== 0) throw new Error(`helm template failed:\n${tpl.stderr}`);
    const { objects, kinds } = renderedKinds(tpl.stdout);
    writeFileSync(join(dest, `${name}-${version}.rendered.yaml`), tpl.stdout);
    rows.push(`| helm template (the .tgz) | ${objects} objects: ${kinds.map((k) => `\`${k}\``).join(", ")} |`);
    if (objects === 0) throw new Error("helm template rendered no objects");

    core.setOutput("tgz", tgz);
    core.setOutput("tgz-sha256", sha);
    core.setOutput("objects", String(objects));
    core.setOutput("kinds", kinds.join(","));
  } catch (err) {
    rows.push(`| ❌ | ${(err as Error).message.split("\n")[0]} |`);
    core.setFailed((err as Error).message);
  } finally {
    md.push("| Step | Result |", "|---|---|", ...rows, "");
    await core.summary.addRaw(md.join("\n"), true).write();
  }
}
