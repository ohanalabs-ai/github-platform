// ⎈ helm chart — the pure core of helm-chart-cicd.yaml: the event → mode decision, the SemVer version scheme,
// the OCI names, Chart.yaml reading, `helm push` output parsing and the markdown bodies. No I/O here: every
// function is covered by lib.test.ts.
//
// Version scheme (every version is a valid SemVer 2.0 string — Helm rejects anything else):
//   PR       <chartVersion>-pr.<N>.<sha7>        pushed to oci://<registry>/<namespace>/pr/<N>/<chart>
//   ref      <chartVersion>-<branch>.<sha7>      pushed to oci://<registry>/<namespace>/<chart>
//   release  <chartVersion>                      pushed to oci://<registry>/<namespace>/<chart>; the tag must be
//                                                <tag-prefix><chartVersion> (default prefix "v"), and a release
//                                                version that already exists is never overwritten
// A chart version that already carries a pre-release (1.2.3-rc.1) gets the identifiers appended with a dot
// (1.2.3-rc.1.pr.7.abc1234). <sha7> is the commit's first 7 hex characters; when those are all digits with a
// leading zero (an invalid SemVer numeric identifier) it is prefixed with "g" (git describe's convention).
// PR charts live in their OWN package (<namespace>/pr/<N>/<chart>), the way docker-multiarch-cicd.yaml keeps PR
// images under <image>/pr/<N>, so pr-delete removes the whole package and can never touch a release version.

export type Mode = "pr" | "ref" | "release" | "delete";

/** SemVer 2.0.0 (semver.org's recommended regular expression). */
export const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export function isSemver(v: string): boolean {
  return SEMVER.test(v);
}

/** One SemVer pre-release identifier from arbitrary text (a branch name, a short sha). */
export function ident(raw: string): string {
  let s = String(raw || "").replace(/[^0-9A-Za-z-]/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "");
  if (!s) throw new Error(`'${raw}' leaves no SemVer identifier`);
  if (/^\d+$/.test(s) && s.length > 1 && s.startsWith("0")) s = `g${s}`;
  return s;
}

export function shaIdent(sha: string): string {
  if (!/^[0-9a-f]{7,40}$/i.test(sha || "")) throw new Error(`'${sha}' is not a git commit sha`);
  return ident(sha.slice(0, 7).toLowerCase());
}

export function withPrerelease(base: string, ids: string[]): string {
  if (base.includes("+")) throw new Error(`chart version ${base} carries build metadata (+…): OCI tags cannot hold it unchanged; drop it from Chart.yaml`);
  return base.includes("-") ? `${base}.${ids.join(".")}` : `${base}-${ids.join(".")}`;
}

export interface VersionInput { mode: Mode; base: string; sha: string; pr?: number; branch?: string; tag?: string; tagPrefix?: string }

export function chartVersionFor(i: VersionInput): string {
  if (!isSemver(i.base)) throw new Error(`Chart.yaml version '${i.base}' is not SemVer 2.0`);
  let v: string;
  if (i.mode === "pr") {
    if (!Number.isInteger(i.pr) || (i.pr as number) <= 0) throw new Error(`PR number '${i.pr}' is invalid`);
    v = withPrerelease(i.base, ["pr", String(i.pr), shaIdent(i.sha)]);
  } else if (i.mode === "ref") {
    v = withPrerelease(i.base, [ident(i.branch || ""), shaIdent(i.sha)]);
  } else if (i.mode === "release") {
    const tag = i.tag || "";
    const prefix = i.tagPrefix ?? "v";
    const bare = prefix && tag.startsWith(prefix) ? tag.slice(prefix.length) : tag;
    if (bare !== i.base) {
      throw new Error(`tag '${tag}' does not release chart version ${i.base}: tag ${prefix}${i.base}${prefix ? ` (or ${i.base})` : ""}, or bump Chart.yaml`);
    }
    v = i.base;
  } else {
    throw new Error(`mode '${i.mode}' builds no chart`);
  }
  if (!isSemver(v)) throw new Error(`computed version '${v}' is not SemVer 2.0`);
  return v;
}

/** The workflow's mode for an event; "" = nothing to do (e.g. a tag push without releases). */
export function modeFor(eventName: string, action: string, refType: string): Mode | "" {
  if (eventName === "pull_request" || eventName === "pull_request_target") return action === "closed" ? "delete" : "pr";
  if (eventName === "push" && refType === "tag") return "release";
  if ((eventName === "push" || eventName === "workflow_dispatch") && refType === "branch") return "ref";
  return "";
}

/** OCI tags allow [A-Za-z0-9_.-]: Helm itself maps SemVer's "+" to "_". */
export function ociTag(version: string): string {
  return version.replace(/\+/g, "_");
}

export function namespaceFor(namespace: string, owner: string): string {
  const ns = (namespace || `${owner}/charts`).trim().toLowerCase().replace(/^\/+|\/+$/g, "");
  if (!/^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/.test(ns)) throw new Error(`namespace '${namespace}' is not a valid OCI repository path`);
  return ns;
}

/** oci://<registry>/<namespace>[/pr/<N>] — what `helm push` takes. */
export function chartRepository(registry: string, namespace: string, pr?: number): string {
  return `oci://${registry || "ghcr.io"}/${namespace}${pr ? `/pr/${pr}` : ""}`;
}

/** <registry>/<namespace>[/pr/<N>]/<chart> — the OCI repository the chart lands in (no scheme). */
export function chartImageBase(repository: string, chart: string): string {
  return `${repository.replace(/^oci:\/\//, "")}/${chart}`;
}

/** The GitHub package a chart lands in: owner = the namespace's first segment, name = the rest [+ pr/<N>] + chart. */
export function chartPackage(namespace: string, chart: string, pr?: number): { owner: string; name: string } {
  const [owner, ...rest] = namespace.split("/");
  return { owner, name: [...rest, ...(pr ? ["pr", String(pr)] : []), chart].join("/") };
}

/** The GitHub package of a PR's chart (what pr-delete removes). */
export function prPackage(namespace: string, chart: string, pr: number): { owner: string; name: string } {
  return chartPackage(namespace, chart, pr);
}

export interface ChartMeta { apiVersion: string; name: string; version: string; appVersion: string; hasDependencies: boolean }

/** The top-level scalars of a Chart.yaml (unindented keys; quotes and trailing comments stripped). */
export function parseChartYaml(text: string): ChartMeta {
  const scalar = (k: string): string => {
    const m = text.match(new RegExp(`^${k}:[ \\t]*(.*)$`, "m"));
    if (!m) return "";
    let v = m[1].replace(/[ \t]+#.*$/, "").trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    return v;
  };
  const meta = { apiVersion: scalar("apiVersion"), name: scalar("name"), version: scalar("version"), appVersion: scalar("appVersion"),
    hasDependencies: /^dependencies:[ \t]*(#.*)?$\n[ \t]*-/m.test(text) };
  if (!meta.name) throw new Error("Chart.yaml has no name");
  if (!meta.version) throw new Error("Chart.yaml has no version");
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(meta.name)) throw new Error(`chart name '${meta.name}' is not a valid OCI path segment`);
  return meta;
}

/** `helm push` prints "Pushed: <ref>" and "Digest: sha256:<hex>" (on stdout or stderr, by version). */
export function parsePushOutput(out: string): { pushed: string; digest: string } {
  const pushed = (out.match(/^Pushed:\s*(\S+)/m) || [])[1] || "";
  const digest = (out.match(/^Digest:\s*(sha256:[0-9a-f]{64})\s*$/m) || [])[1] || "";
  if (!digest) throw new Error(`helm push printed no digest:\n${out}`);
  return { pushed, digest };
}

export function packageUrl(owner: string, name: string): string {
  return `https://github.com/orgs/${owner}/packages/container/package/${name.split("/").map(encodeURIComponent).join("%2F")}`;
}

export function commentMarker(chart: string): string {
  return `<!-- helm-chart-meta: ${chart} -->`;
}

export interface MetaComment {
  chart: string; version: string; ref: string; digest: string; tgzSha256: string; mode: Mode;
  provenance: string; packageLink: string; runUrl: string;
}

export function metaCommentBody(c: MetaComment): string {
  const repo = c.ref.replace(/:[^:/]+$/, "");
  return [commentMarker(c.chart), `## ⎈ Helm chart — \`${c.chart}\` \`${c.version}\``, "",
    "| Property | Value |", "|---|---|",
    `| Build | ${c.mode} |`,
    `| Chart | \`${c.ref}\` |`,
    `| Digest | \`${c.digest}\` |`,
    `| Package (.tgz) sha256 | \`${c.tgzSha256}\` |`,
    `| Provenance | ${c.provenance} |`,
    `| Package | [${c.packageLink.replace(/^https:\/\/github\.com\//, "")}](${c.packageLink}) |`,
    `| Workflow run | [View workflow run](${c.runUrl}) |`, "",
    "```sh", `helm pull ${repo} --version ${c.version}`, `helm template <release> ${repo} --version ${c.version}`, "```",
    ...(c.mode === "pr" ? ["", "_This PR's chart package is deleted when the PR closes._"] : [])].join("\n");
}

export function provenanceCell(mode: string): string {
  switch (mode) {
    case "github": return "GitHub artifact attestation (`gh attestation verify oci://<chart>@<digest>`)";
    case "cosign": return "cosign keyless (Sigstore public Rekor)";
    default: return "none in this job (private repo: sign the digest with docker-image-attest.yaml using the `build_identity` output)";
  }
}
