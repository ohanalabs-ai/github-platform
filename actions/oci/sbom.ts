// 🧾 oci sbom — the SBOM coverage gate. A builder can produce an image the SBOM tools cannot see into:
// rules_go 0.50.1 links a Go binary whose build info carries only the Go version (no `path` line), so Syft
// catalogs NOTHING — the image-security scan then reports 0 packages and stays green while the Go stdlib's
// CVEs go unseen (planeodev/bazel-nix-go-service-example PR 1, 2026-12-01). This step reads the SBOM the
// workflow generated (Syft, anchore/sbom-action — the same document it attests and the scan consumes),
// lists what it found, and FAILS below `MIN_PACKAGES` so a blind SBOM never ships silently.
//
// It also flags an end-of-life Go runtime: Go supports the two newest minor releases (go.dev/doc/devel/release),
// read from https://go.dev/dl/?mode=json. A warning, not a failure (the scan's CVE gate is the policy); a
// failed lookup is reported and skipped.
//
// env: SBOM_FILE (SPDX JSON), MIN_PACKAGES (default 1; 0 turns the gate off), IMAGE (for the summary)
// outputs: packages (count), go-stdlib (comma list of Go versions found, e.g. go1.26.11), go-eol (the EOL ones)
import { readFileSync } from "node:fs";
import type { Ctx } from "./types.ts";

export interface SbomPackage { name: string; version: string; purl: string }

interface SpdxPackage { SPDXID?: string; name?: string; versionInfo?: string; externalRefs?: Array<{ referenceType?: string; referenceLocator?: string }> }

/** The software packages of an SPDX document — the document's own root (the image / directory) excluded. */
export function sbomPackages(spdxJson: string): SbomPackage[] {
  let doc: { packages?: SpdxPackage[] };
  try {
    doc = JSON.parse(spdxJson);
  } catch {
    throw new Error("the SBOM is not JSON");
  }
  return (doc.packages || [])
    .filter((p) => !(p.SPDXID || "").startsWith("SPDXRef-DocumentRoot"))
    .map((p) => ({
      name: p.name || "",
      version: p.versionInfo || "",
      purl: (p.externalRefs || []).find((r) => r.referenceType === "purl")?.referenceLocator || "",
    }));
}

/** Go toolchains the SBOM names (Syft records the runtime as package `stdlib`, version goX.Y.Z). */
export function goStdlib(pkgs: SbomPackage[]): string[] {
  return [...new Set(pkgs.filter((p) => p.name === "stdlib" && /^go\d/.test(p.version)).map((p) => p.version))];
}

/** go1.23.12 → "1.23" */
export function goMinor(v: string): string {
  const m = /^go(\d+)\.(\d+)/.exec(v);
  return m ? `${m[1]}.${m[2]}` : "";
}

/** The supported minors from go.dev's stable release list (the two newest: [{version:"go1.27.4",stable:true},…]). */
export function supportedMinors(dlJson: string): string[] {
  const rel = JSON.parse(dlJson) as Array<{ version: string; stable?: boolean }>;
  return [...new Set(rel.filter((r) => r.stable !== false).map((r) => goMinor(r.version)).filter(Boolean))];
}

export function eolGo(found: string[], supported: string[]): string[] {
  return supported.length ? found.filter((v) => !supported.includes(goMinor(v))) : [];
}

export default async function run({ core }: Ctx): Promise<void> {
  const min = Number(process.env.MIN_PACKAGES ?? "1");
  const md = ["## 🧾 SBOM coverage", ""];
  try {
    const pkgs = sbomPackages(readFileSync(process.env.SBOM_FILE || "", "utf8"));
    const go = goStdlib(pkgs);
    core.setOutput("packages", pkgs.length);
    core.setOutput("go-stdlib", go.join(","));
    md.push(`\`${process.env.IMAGE}\`: **${pkgs.length}** package(s)${go.length ? `, Go runtime ${go.map((v) => `\`${v}\``).join(", ")}` : ""}.`, "");
    if (pkgs.length) {
      md.push("| Package | Version | purl |", "|---|---|---|",
        ...pkgs.slice(0, 50).map((p) => `| ${p.name} | ${p.version} | \`${p.purl}\` |`),
        ...(pkgs.length > 50 ? [`| … ${pkgs.length - 50} more | | |`] : []), "");
    }
    if (go.length) {
      try {
        const r = await fetch("https://go.dev/dl/?mode=json");
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const supported = supportedMinors(await r.text());
        const eol = eolGo(go, supported);
        core.setOutput("go-eol", eol.join(","));
        if (eol.length) {
          core.warning(`end-of-life Go runtime in the image: ${eol.join(", ")} (supported: ${supported.map((m) => `go${m}`).join(", ")}). Move the Go SDK to a supported release.`);
          md.push(`⚠️ **End-of-life Go**: ${eol.map((v) => `\`${v}\``).join(", ")} — supported: ${supported.map((m) => `go${m}`).join(", ")} (https://go.dev/doc/devel/release).`, "");
        } else {
          md.push(`Go runtime supported (${supported.map((m) => `go${m}`).join(", ")}).`, "");
        }
      } catch (e) {
        md.push(`Go end-of-life check skipped: go.dev/dl lookup failed (${(e as Error).message}).`, "");
      }
    }
    if (pkgs.length < min) {
      throw new Error(`the SBOM lists ${pkgs.length} package(s), below sbom-min-packages=${min}: the scan would see nothing in this image. ` +
        "For Go built by Bazel: rules_go must embed build info Syft can read (rules_go 0.65.0 does; 0.50.1 embeds only the Go version). " +
        "Set sbom-min-packages: 0 only for an image that really contains no software.");
    }
  } catch (e) {
    md.push(`❌ ${(e as Error).message}`, "");
    core.setFailed((e as Error).message);
  } finally {
    await core.summary.addRaw(md.join("\n"), true).write();
  }
}
