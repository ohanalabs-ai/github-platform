// 📦 oci — the pure core of oci-build-cicd.yaml: image names, tag schemes, builder policy, OCI layout
// checks and the markdown bodies. No I/O here: every function is covered by lib.test.ts.
//
// The NAME and TAG schemes are the ones docker-multiarch-cicd.yaml computes in bash (its `Compute vars`,
// `Consolidate build vars` steps and ohanalabs-ai/actions/docker/ref-build's `Build tag override lines`),
// so a repo can switch builders without its consumers seeing a different image reference:
//   PR       <base>/pr/<N>:<merge-sha>, :<merge-sha7>, :head-<head-sha>
//   ref      <base>:<ref-slug>-<sha7>, <base>:<sha>
//   release  <base>:<tag>, <base>:<sha> (+ <base>:latest on a stable semver tag)
// with <base> = <registry>/<owner>/<repo>[/<image-name-suffix>], all lower case.

export const BUILDERS = ["bazel", "nix", "bazel-nix"] as const;
export type Builder = (typeof BUILDERS)[number];
/** Builders this version implements (ohanalabs-ai/github-platform#82: phase 0 = bazel, phase 1 = nix). */
export const IMPLEMENTED: readonly Builder[] = ["bazel", "nix"];

/** null when the builder can run; otherwise the error message the workflow fails with. */
export function builderProblem(builder: string): string | null {
  const b = (builder || "").trim();
  if (!(BUILDERS as readonly string[]).includes(b)) {
    return `builder '${b}' is not one of ${BUILDERS.join(" | ")}.`;
  }
  if (!IMPLEMENTED.includes(b as Builder)) {
    return `builder '${b}' is not implemented yet: this version of oci-build-cicd.yaml builds with ${IMPLEMENTED.join(", ")} only ` +
      `(bazel-nix is a later phase of https://github.com/ohanalabs-ai/github-platform/issues/82). Use builder: bazel or nix.`;
  }
  return null;
}

export function normalizeSuffix(suffix: string): string {
  return (suffix || "").trim().toLowerCase().replace(/^\/+|\/+$/g, "");
}

export function imageBase(registry: string, repository: string, suffix: string): string {
  const s = normalizeSuffix(suffix);
  const base = `${registry || "ghcr.io"}/${repository.toLowerCase()}`;
  return s ? `${base}/${s}` : base;
}

/** Docker tags allow only [A-Za-z0-9._-]: a branch like vionix/base-0.9.11 becomes vionix-base-0.9.11. */
export function refSlug(ref: string): string {
  return ref.replace(/[^A-Za-z0-9._-]/g, "-");
}

export const STABLE_SEMVER = /^v?[0-9]+\.[0-9]+\.[0-9]+$/;

export function prTags(base: string, pr: number, mergeSha: string, headSha: string): { prBase: string; tags: string[] } {
  const prBase = `${base}/pr/${pr}`;
  return { prBase, tags: [`${prBase}:${mergeSha}`, `${prBase}:${mergeSha.slice(0, 7)}`, `${prBase}:head-${headSha}`] };
}

export function refTags(base: string, ref: string, sha: string): { imageTag: string; tags: string[] } {
  const imageTag = `${base}:${refSlug(ref)}-${sha.slice(0, 7)}`;
  return { imageTag, tags: [imageTag, `${base}:${sha}`] };
}

export function releaseTags(base: string, tag: string, sha: string, pushLatest: boolean): string[] {
  const tags = [`${base}:${tag}`, `${base}:${sha}`];
  if (pushLatest && STABLE_SEMVER.test(tag)) tags.push(`${base}:latest`);
  return tags;
}

/** Docker Hub allows one path segment: <owner>/<repo>-<suffix>. */
export function dockerhubRepo(repository: string, suffix: string): string {
  const s = normalizeSuffix(suffix);
  const r = repository.toLowerCase();
  return s ? `${r}-${s.replace(/\//g, "-")}` : r;
}

export function isPrerelease(tag: string): boolean {
  return /(?:^|[-.])(alpha|beta|rc|pre)(?:[-./\d]|$)/i.test(tag);
}

export function parsePlatforms(csv: string): string[] {
  return (csv || "").split(",").map((p) => p.trim()).filter(Boolean);
}

// ---- OCI image layout (what `bazel build` of an oci_image / oci_image_index leaves on disk) ----------

export const INDEX_TYPES = ["application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json"];

export interface Descriptor { mediaType?: string; digest: string; size?: number; platform?: { os: string; architecture: string; variant?: string } }

/** The one manifest an image layout's index.json points at (rules_oci writes exactly one). */
export function layoutRoot(indexJson: string): Descriptor {
  let idx: { manifests?: Descriptor[] };
  try {
    idx = JSON.parse(indexJson);
  } catch {
    throw new Error("index.json of the image layout is not JSON");
  }
  const m = idx.manifests || [];
  if (m.length !== 1) throw new Error(`the image layout's index.json lists ${m.length} manifests; expected exactly 1 (one oci_image or one oci_image_index)`);
  if (!/^sha256:[0-9a-f]{64}$/.test(m[0].digest || "")) throw new Error(`the image layout's root digest '${m[0].digest}' is not a sha256 digest`);
  return m[0];
}

export function platformString(p?: Descriptor["platform"]): string {
  if (!p) return "";
  return [p.os, p.architecture, p.variant].filter(Boolean).join("/");
}

/** Platforms of an index manifest, in order. Attestation manifests (unknown/unknown) are skipped. */
export function indexPlatforms(manifestJson: string): string[] {
  const m = JSON.parse(manifestJson) as { manifests?: Descriptor[] };
  return (m.manifests || []).map((d) => platformString(d.platform)).filter((p) => p && p !== "unknown/unknown");
}

/** Platforms of a single image (its config blob's os/architecture). */
export function configPlatform(configJson: string): string {
  const c = JSON.parse(configJson) as { os?: string; architecture?: string; variant?: string };
  return [c.os, c.architecture, c.variant].filter(Boolean).join("/");
}

/** Requested platforms that the built image does not contain, and built ones nobody asked for. */
/** linux/arm64/v8 is linux/arm64 (v8 is arm64's default variant, OCI image-index spec); everything else as is. */
export function normalizePlatform(p: string): string {
  return p.replace(/^([^/]+)\/arm64\/v8$/, "$1/arm64");
}

export function platformDiff(requested: string[], built: string[]): { missing: string[]; extra: string[] } {
  const r = requested.map(normalizePlatform);
  const b = built.map(normalizePlatform);
  return { missing: requested.filter((p) => !b.includes(normalizePlatform(p))), extra: built.filter((p) => !r.includes(normalizePlatform(p))) };
}

// ---- Nix: one native build per platform -------------------------------------------------------------------

/** The platforms builder: nix can build (natively, one GitHub-hosted runner each) and the Nix system of each. */
export const NIX_PLATFORMS: Record<string, { system: string; arch: string }> = {
  "linux/amd64": { system: "x86_64-linux", arch: "amd64" },
  "linux/arm64": { system: "aarch64-linux", arch: "arm64" },
};

/** Requested platforms builder: nix cannot build (no native runner mapping). */
export function nixUnsupported(platforms: string[]): string[] {
  return platforms.filter((p) => !NIX_PLATFORMS[p]);
}

/** The platform of a Docker image archive, from its manifest.json and the config it names. */
export function archiveConfigName(manifestJson: string): string {
  const m = JSON.parse(manifestJson) as Array<{ Config?: string }>;
  if (!Array.isArray(m) || m.length !== 1 || !m[0].Config) {
    throw new Error(`the image archive's manifest.json lists ${Array.isArray(m) ? m.length : 0} images; expected exactly 1 with a Config`);
  }
  return m[0].Config;
}

// ---- SLSA provenance predicate for the cosign (keyless) mode -----------------------------------------

export interface ProvenanceEnv {
  serverUrl: string; repository: string; ref: string; sha: string; workflowRef: string;
  runId: string; runAttempt: string; eventName: string; startedOn: string; buildType: string;
}

/** The same SLSA v1 predicate docker-multiarch-cicd.yaml writes with jq before `cosign attest`. */
export function slsaPredicate(e: ProvenanceEnv): Record<string, unknown> {
  const repo = `${e.serverUrl}/${e.repository}`;
  return {
    buildDefinition: {
      buildType: e.buildType,
      externalParameters: { repository: repo, ref: e.ref, workflow: e.workflowRef },
      internalParameters: { event: e.eventName, runId: e.runId, runAttempt: e.runAttempt },
      resolvedDependencies: [{ uri: `git+${repo}@${e.ref}`, digest: { gitCommit: e.sha } }],
    },
    runDetails: {
      builder: { id: `${e.serverUrl}/${e.workflowRef}` },
      metadata: { invocationId: `${repo}/actions/runs/${e.runId}/attempts/${e.runAttempt}`, startedOn: e.startedOn },
    },
  };
}

// ---- markdown -------------------------------------------------------------------------------------------

export function commentMarker(suffix: string): string {
  const s = normalizeSuffix(suffix);
  return `<!-- oci-meta${s ? ": " + s : ""} -->`;
}

export function packageUrl(image: string): string {
  const m = image.match(/^ghcr\.io\/([^/]+)\/(.+)$/);
  if (!m) return image;
  return `https://github.com/orgs/${m[1]}/packages/container/package/${m[2].split("/").map(encodeURIComponent).join("%2F")}`;
}

export interface MetaComment {
  marker: string; heading: string; image: string; digest: string; tags: string[];
  builder: string; target: string; platforms: string[]; ref?: string; subject?: string; provenance?: string; runUrl?: string; extra?: string;
}

export function metaCommentBody(c: MetaComment): string {
  const rows = [
    ...(c.ref ? [`| Ref | \`${c.ref}\` |`] : []),
    `| Image | [${c.image}](${packageUrl(c.image)}) |`,
    `| Digest | \`${c.digest}\` |`,
    ...(c.subject ? [`| Subject | \`${c.subject}\` |`] : []),
    `| Builder | \`${c.builder}\` (\`${c.target}\`) |`,
    `| Platforms | ${c.platforms.map((p) => `\`${p}\``).join(", ")} |`,
    ...(c.provenance ? [`| Provenance | ${c.provenance} |`] : []),
    ...(c.runUrl ? [`| Workflow run | [View workflow run](${c.runUrl}) |`] : []),
  ];
  return [c.marker, `## OCI image metadata — \`${c.heading}\``, "", "| Property | Value |", "|---|---|", ...rows, "",
    "**Tags**", "```", ...c.tags, "```", ...(c.extra ? ["", c.extra] : [])].join("\n");
}

export function provenanceCell(verified: string, attestedBy: string, status: string): string {
  if (verified === "true") return `✅ verified (${attestedBy})`;
  return status === "not-attested" ? "❕ not attested (informational)" : "❌ verification failed";
}

export const SLSA_START = "<!-- slsa-report:start -->";
export const SLSA_END = "<!-- slsa-report:end -->";

/** Inserts (or replaces) the SLSA section of a release body. */
export function withSlsaSection(body: string, section: string): string {
  const block = `${SLSA_START}\n${section}\n${SLSA_END}`;
  const re = /<!-- slsa-report:start -->[\s\S]*?<!-- slsa-report:end -->/m;
  return re.test(body || "") ? body.replace(re, block) : `${(body || "").trimEnd()}\n\n${block}`.trim();
}

/** Table cell escaping for values put into the run summary. */
export function cell(v: string): string {
  return String(v).replace(/\|/g, "\\|").replace(/\n/g, " ");
}
