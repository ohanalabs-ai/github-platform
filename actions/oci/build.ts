// 🏗️ oci build — the one step that differs between builders: produce an OCI image layout on disk.
//   bazel      `bazel build <target>` of an oci_image / oci_image_index (rules_oci); the layout is the
//              target's output directory (found with `bazel cquery --output=files`).
//   nix        the per-platform Docker image archives the nix-image matrix jobs built (nix.ts) arrive in
//              NIX_IMAGES_DIR (one <arch>.tar each); this step checks each one's platform and computes the
//              manifest digest crane will push it under (`crane digest --tarball`). push.ts then pushes them by
//              digest and writes the index.
//   bazel-nix  the per-platform OCI layouts the bazel-nix-image matrix jobs built (bazelnix.ts: Bazel with Nix
//              toolchains builds for the host only, so one native runner per platform) arrive in IMAGES_DIR, one
//              <arch>/ layout + build-<arch>.json claim each; the claim's digest is re-checked against the layout.
//   nix and bazel-nix go through the same IMAGES contract: push.ts pushes each image by digest, then the index.
// The repo owns the target (and so its platforms: rules_oci builds them with platform transitions); this
// step owns nothing about names or tags. It verifies the layout instead: exactly one root manifest, a
// sha256 digest, and every platform in the `platforms` input present in the image.
//
// Caching: Bazel's --disk_cache (action outputs) and --repository_cache (downloaded modules, the Go SDK,
// http_file archives) live under BAZEL_CACHE_ROOT, which the workflow saves and restores with actions/cache.
//
// env: BUILDER, CONTEXT, TARGET, PLATFORMS (csv, e.g. linux/amd64,linux/arm64), BAZEL_ARGS (extra flags, one
//      per line), BAZEL_CACHE_ROOT
//      nix, bazel-nix: IMAGES_DIR (NIX_IMAGES_DIR is the older name)
// outputs: layout (absolute path), digest, media-type, platforms (csv, as built)
//          nix, bazel-nix: images (JSON [{archive | layout, platform, digest}]), platforms; the digest is the
//          index's, known after push
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { INDEX_TYPES, builderProblem, configPlatform, indexPlatforms, layoutRoot, normalizePlatform, parsePlatforms, platformDiff } from "./lib.ts";
import { archivePlatform } from "./nix.ts";
import type { Ctx } from "./types.ts";

export interface NixImage { archive: string; layout?: string; platform: string; digest: string }

export function bazelFlags(cacheRoot: string, hasLock: boolean, extra: string): string[] {
  return [
    `--disk_cache=${join(cacheRoot, "disk")}`,
    `--repository_cache=${join(cacheRoot, "repo")}`,
    ...(hasLock ? ["--lockfile_mode=error"] : []),
    "--color=no",
    "--curses=no",
    "--show_progress_rate_limit=30",
    ...extra.split(/\r?\n/).map((l) => l.trim()).filter(Boolean),
  ];
}

/** The single directory a target outputs, from `bazel cquery --output=files` lines. */
export function layoutPathFrom(cqueryStdout: string, target: string): string {
  const files = cqueryStdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (files.length !== 1) {
    throw new Error(`${target} outputs ${files.length} files (${files.join(", ") || "none"}); expected the one OCI layout directory of an oci_image or oci_image_index`);
  }
  return files[0];
}

export function blobPath(layout: string, digest: string): string {
  const [alg, hex] = digest.split(":");
  return join(layout, "blobs", alg, hex);
}

/** The root digest, media type and platforms of an OCI image layout (one root manifest; an index or one image). */
export function inspectLayout(layout: string): { digest: string; mediaType: string; platforms: string[]; isIndex: boolean } {
  if (!existsSync(join(layout, "oci-layout")) || !existsSync(join(layout, "index.json"))) {
    throw new Error(`${layout} is not an OCI image layout (no oci-layout / index.json)`);
  }
  const root = layoutRoot(readFileSync(join(layout, "index.json"), "utf8"));
  const manifest = readFileSync(blobPath(layout, root.digest), "utf8");
  const mediaType = root.mediaType || (JSON.parse(manifest) as { mediaType?: string }).mediaType || "";
  if (INDEX_TYPES.includes(mediaType)) return { digest: root.digest, mediaType, platforms: indexPlatforms(manifest), isIndex: true };
  const cfg = (JSON.parse(manifest) as { config: { digest: string } }).config;
  return { digest: root.digest, mediaType, platforms: [configPlatform(readFileSync(blobPath(layout, cfg.digest), "utf8"))], isIndex: false };
}

export default async function run({ core, exec }: Ctx): Promise<void> {
  const md: string[] = ["## 🏗️ OCI build", ""];
  const builder = process.env.BUILDER || "";
  const target = process.env.TARGET || "//:image";
  try {
    const problem = builderProblem(builder);
    if (problem) throw new Error(problem);
    if (builder === "nix" || builder === "bazel-nix") {
      await collectImages(core, exec, md);
      return;
    }
    const context = resolve(process.env.CONTEXT || ".");
    if (!existsSync(join(context, "MODULE.bazel"))) {
      throw new Error(`no MODULE.bazel in ${context}: the context input must be the Bazel module root (the directory with MODULE.bazel and .bazelversion)`);
    }
    const hasLock = existsSync(join(context, "MODULE.bazel.lock"));
    if (!hasLock) core.warning(`no MODULE.bazel.lock in ${context}: module resolution is not locked. Commit it (bazel mod deps --lockfile_mode=update).`);
    const flags = bazelFlags(process.env.BAZEL_CACHE_ROOT || join(process.env.HOME || "/tmp", ".cache", "oci-bazel"), hasLock, process.env.BAZEL_ARGS || "");

    md.push(`\`bazel build ${flags.join(" ")} -- ${target}\` in \`${process.env.CONTEXT || "."}\``, "");
    await exec.exec("bazel", ["build", ...flags, "--", target], { cwd: context });

    const files = await exec.getExecOutput("bazel", ["cquery", ...flags, "--output=files", "--", target], { cwd: context, silent: true });
    const rel = layoutPathFrom(files.stdout, target);
    const execRoot = (await exec.getExecOutput("bazel", ["info", ...flags, "execution_root"], { cwd: context, silent: true })).stdout.trim();
    const layout = isAbsolute(rel) ? rel : join(execRoot, rel);
    if (!statSync(layout).isDirectory() || !existsSync(join(layout, "oci-layout"))) {
      throw new Error(`${target} output ${rel} is not an OCI image layout (no oci-layout file): the target must be an oci_image or oci_image_index`);
    }

    const { digest: rootDigest, mediaType, platforms: built } = inspectLayout(layout);
    const root = { digest: rootDigest };
    const requested = parsePlatforms(process.env.PLATFORMS || "");
    const { missing, extra } = platformDiff(requested, built);
    md.push("| Property | Value |", "|---|---|", `| Target | \`${target}\` |`, `| Layout | \`${rel}\` |`,
      `| Root manifest | \`${mediaType}\` |`, `| Digest | \`${root.digest}\` |`, `| Platforms built | ${built.map((p) => `\`${p}\``).join(", ")} |`,
      `| Platforms requested | ${requested.map((p) => `\`${p}\``).join(", ")} |`, "");
    if (missing.length) {
      throw new Error(`${target} does not contain ${missing.join(", ")} (it builds ${built.join(", ") || "no platform"}). ` +
        `Bazel builds the platforms the target declares (oci_image_index over a platform transition); add them there, or narrow the platforms input.`);
    }
    if (extra.length) core.warning(`${target} also contains ${extra.join(", ")}, which the platforms input does not list.`);

    core.setOutput("layout", layout);
    core.setOutput("digest", root.digest);
    core.setOutput("media-type", mediaType);
    core.setOutput("platforms", built.join(","));
  } catch (e) {
    md.push(`❌ ${(e as Error).message}`, "");
    core.setFailed((e as Error).message);
  } finally {
    await core.summary.addRaw(md.join("\n"), true).write();
  }
}

/** A build.json claim (§5.1 of DESIGN-bazel-build-coverage.md): paths relative to the artifact root. */
export interface Claim { archive?: string; layout?: string; platform: string; digest: string }

/** §5.3 checks on what an untrusted job claims, before any file is read: shape, relative paths, digests, uniqueness. */
export function claimProblems(claims: Claim[]): string[] {
  const p: string[] = [];
  const seen = new Set<string>();
  for (const c of claims) {
    const path = c.archive ?? c.layout ?? "";
    if ((c.archive === undefined) === (c.layout === undefined)) p.push(`claim for ${c.platform} must name exactly one of archive / layout`);
    if (!path || isAbsolute(path) || path.split(/[\\/]/).includes("..")) p.push(`claim path '${path}' must be relative, without '..'`);
    if (!/^sha256:[0-9a-f]{64}$/.test(c.digest || "")) p.push(`claim digest '${c.digest}' is not sha256:<64 hex>`);
    const plat = normalizePlatform(c.platform || "");
    if (seen.has(plat)) p.push(`two claims for ${c.platform}`);
    seen.add(plat);
  }
  return p;
}

/**
 * The per-platform images the untrusted matrix jobs uploaded into IMAGES_DIR (NIX_IMAGES_DIR):
 *   nix        <arch>.tar Docker image archives (PR 85), digest from `crane digest --tarball`;
 *   bazel-nix  <arch>/ OCI image layouts of ONE image each, claimed in build-<arch>.json, digest = the layout root.
 * Every claim is re-checked (§5.3): the digest recomputed, the platform read from the image config. The output
 * is the IMAGES contract push.ts publishes by digest: [{archive | layout, platform, digest}] (absolute paths).
 */
async function collectImages(core: Ctx["core"], exec: Ctx["exec"], md: string[]): Promise<void> {
  const dir = process.env.IMAGES_DIR || process.env.NIX_IMAGES_DIR || "";
  if (!dir || !existsSync(dir)) throw new Error(`no image directory ${dir || "(IMAGES_DIR unset)"}: did the per-platform jobs run and upload their images?`);
  const claimFiles = readdirSync(dir).filter((n) => /^build-[a-z0-9]+\.json$/.test(n)).sort();
  let claims: Claim[];
  if (claimFiles.length) {
    claims = claimFiles.flatMap((f) => (JSON.parse(readFileSync(join(dir, f), "utf8")) as { images?: Claim[] }).images || []);
  } else {
    // PR 85 nix legs upload bare <arch>.tar archives; their digest is computed here.
    claims = readdirSync(dir).filter((n) => n.endsWith(".tar")).sort().map((t) => ({ archive: t, platform: "", digest: "" }));
  }
  if (!claims.length) throw new Error(`no images in ${dir}: did the per-platform jobs run and upload them?`);
  const images: NixImage[] = [];
  for (const c of claims) {
    if (c.archive !== undefined) {
      const archive = join(dir, c.archive);
      const platform = archivePlatform(archive);
      const digest = (await exec.getExecOutput("crane", ["digest", "--tarball", archive], { silent: true })).stdout.trim();
      if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`crane digest --tarball ${c.archive} printed '${digest}'`);
      if (c.digest && c.digest !== digest) throw new Error(`${c.archive}: claimed ${c.digest}, crane digest --tarball says ${digest}`);
      if (c.platform && normalizePlatform(c.platform) !== normalizePlatform(platform)) throw new Error(`${c.archive}: claimed ${c.platform}, its config says ${platform}`);
      c.platform = platform;
      c.digest = digest;
      images.push({ archive, platform, digest });
    } else {
      const bad = claimProblems([c]);
      if (bad.length) throw new Error(bad.join("; "));
      const layout = join(dir, c.layout || "");
      const got = inspectLayout(layout);
      if (got.isIndex) throw new Error(`${c.layout}: the layout is an image index; a per-platform leg must hand over ONE image`);
      if (got.digest !== c.digest) throw new Error(`${c.layout}: claimed ${c.digest}, the layout's root digest is ${got.digest}`);
      if (normalizePlatform(got.platforms[0]) !== normalizePlatform(c.platform)) throw new Error(`${c.layout}: claimed ${c.platform}, its config says ${got.platforms[0]}`);
      images.push({ archive: "", layout, platform: got.platforms[0], digest: got.digest });
    }
  }
  const problems = claimProblems(images.map((i) => (i.layout ? { layout: "x", platform: i.platform, digest: i.digest } : { archive: "x", platform: i.platform, digest: i.digest })));
  if (problems.length) throw new Error(problems.join("; "));
  const built = images.map((i) => i.platform);
  const requested = parsePlatforms(process.env.PLATFORMS || "");
  const { missing, extra } = platformDiff(requested, built);
  md.push("| Platform | Image | Manifest digest |", "|---|---|---|",
    ...images.map((i) => `| \`${i.platform}\` | \`${(i.layout || i.archive).split("/").pop()}\`${i.layout ? " (OCI layout)" : " (archive)"} | \`${i.digest}\` |`), "");
  if (missing.length) throw new Error(`no image for ${missing.join(", ")} (built: ${built.join(", ")})`);
  if (extra.length) core.warning(`images for ${extra.join(", ")} were built but are not in the platforms input`);
  core.setOutput("images", JSON.stringify(images));
  core.setOutput("platforms", built.join(","));
  core.setOutput("media-type", "application/vnd.oci.image.index.v1+json");
}
