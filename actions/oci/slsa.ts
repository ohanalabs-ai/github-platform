// 🛡️ oci slsa — the slsa-report job's own logic around actions/docker/build-attestation (the verifier):
//   resolve  pick the build that ran (release over ref) and check it produced subject/base/digest/ref
//   summary  the verification result table in the run summary
//
// env (resolve): REF_RESULT, REF_SUBJECT, REF_IMAGE_BASE, REF_DIGEST, REF_NAME, REF_TITLE, and the RELEASE_* twins
// env (summary): BUILD_TYPE, REF_NAME, SUBJECT, MODE_USED, STATUS, VERIFIED, DECLARED_SLSA_BUILD_LEVEL, REPORT
// outputs (resolve): subject, image_base, digest, ref_name, title, build_type
import type { Ctx } from "./types.ts";

export interface BuildSide { result: string; subject: string; imageBase: string; digest: string; refName: string; title: string }

export function pickBuild(ref: BuildSide, release: BuildSide): { side: BuildSide; buildType: "ref" | "release" } {
  if (release.result === "success") return { side: release, buildType: "release" };
  if (ref.result === "success") return { side: ref, buildType: "ref" };
  throw new Error("no successful build is available for SLSA verification");
}

export function missingInputs(s: BuildSide): string[] {
  return (["subject", "imageBase", "digest", "refName"] as const).filter((k) => !s[k]);
}

const side = (p: string): BuildSide => ({
  result: process.env[`${p}_RESULT`] || "", subject: process.env[`${p}_SUBJECT`] || "", imageBase: process.env[`${p}_IMAGE_BASE`] || "",
  digest: process.env[`${p}_DIGEST`] || "", refName: process.env[`${p}_NAME`] || process.env[`${p}_REF_NAME`] || "", title: process.env[`${p}_TITLE`] || "",
});

export default async function run({ core, context }: Ctx): Promise<void> {
  const e = process.env;
  if ((e.MODE || "resolve") === "summary") {
    const runUrl = `${context.serverUrl}/${context.repo.owner}/${context.repo.repo}/actions/runs/${context.runId}`;
    await core.summary.addRaw(["", "## SLSA verification result", "", "| Property | Value |", "|---|---|",
      `| Build type | \`${e.BUILD_TYPE}\` |`, `| Ref | \`${e.REF_NAME}\` |`, `| Attested by | \`${e.MODE_USED}\` (${e.STATUS}) |`,
      `| Verified | \`${e.VERIFIED}\` |`, `| Subject | \`${e.SUBJECT}\` |`, `| Workflow run | [View workflow run](${runUrl}) |`,
      `| Declared SLSA Build level | \`${e.DECLARED_SLSA_BUILD_LEVEL}\` |`, "", e.REPORT || "", ""].join("\n"), true).write();
    return;
  }
  const md = ["## 🛡️ SLSA report inputs", ""];
  try {
    const { side: s, buildType } = pickBuild(side("REF"), side("RELEASE"));
    const missing = missingInputs(s);
    if (missing.length) throw new Error(`the successful ${buildType} build did not provide ${missing.join(", ")}`);
    const title = s.title || (buildType === "release" ? "SLSA verification (release build)" : "SLSA verification (merge/ref build)");
    const out = { subject: s.subject, image_base: s.imageBase, digest: s.digest, ref_name: s.refName, title, build_type: buildType };
    for (const [k, v] of Object.entries(out)) core.setOutput(k, v);
    md.push("| Property | Value |", "|---|---|", `| Build type | \`${buildType}\` |`, `| Ref | \`${s.refName}\` |`,
      `| Image | \`${s.imageBase}\` |`, `| Digest | \`${s.digest}\` |`, `| Subject | \`${s.subject}\` |`, "");
  } catch (err) {
    md.push(`❌ ${(err as Error).message}`, "");
    core.setFailed((err as Error).message);
  } finally {
    await core.summary.addRaw(md.join("\n"), true).write();
  }
}
