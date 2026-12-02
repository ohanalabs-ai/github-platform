// 🏗️ oci build — the one step that differs between builders: produce an OCI image layout on disk.
//   bazel      `bazel build <target>` of an oci_image / oci_image_index (rules_oci); the layout is the
//              target's output directory (found with `bazel cquery --output=files`).
//   nix        the per-platform Docker image archives the nix-image matrix jobs built (nix.ts) arrive in
//              NIX_IMAGES_DIR (one <arch>.tar each); this step checks each one's platform and computes the
//              manifest digest crane will push it under (`crane digest --tarball`). push.ts then pushes them by
//              digest and writes the index.
//   bazel-nix  refused (a later phase of ohanalabs-ai/github-platform#82).
// The repo owns the target (and so its platforms: rules_oci builds them with platform transitions); this
// step owns nothing about names or tags. It verifies the layout instead: exactly one root manifest, a
// sha256 digest, and every platform in the `platforms` input present in the image.
//
// Caching: Bazel's --disk_cache (action outputs) and --repository_cache (downloaded modules, the Go SDK,
// http_file archives) live under BAZEL_CACHE_ROOT, which the workflow saves and restores with actions/cache.
//
// env: BUILDER, CONTEXT, TARGET, PLATFORMS (csv, e.g. linux/amd64,linux/arm64), BAZEL_ARGS (extra flags, one
//      per line), BAZEL_CACHE_ROOT
//      nix: NIX_IMAGES_DIR
// outputs: layout (absolute path), digest, media-type, platforms (csv, as built)
//          nix: images (JSON [{archive, platform, digest}]), platforms; digest is the index's, known after push
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { INDEX_TYPES, builderProblem, configPlatform, indexPlatforms, layoutRoot, parsePlatforms, platformDiff } from "./lib.ts";
import { archivePlatform } from "./nix.ts";
import type { Ctx } from "./types.ts";

export interface NixImage { archive: string; platform: string; digest: string }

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

export default async function run({ core, exec }: Ctx): Promise<void> {
  const md: string[] = ["## 🏗️ OCI build", ""];
  const builder = process.env.BUILDER || "";
  const target = process.env.TARGET || "//:image";
  try {
    const problem = builderProblem(builder);
    if (problem) throw new Error(problem);
    if (builder === "nix") {
      await nixImages(core, exec, md);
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

    const root = layoutRoot(readFileSync(join(layout, "index.json"), "utf8"));
    const manifest = readFileSync(blobPath(layout, root.digest), "utf8");
    const mediaType = root.mediaType || (JSON.parse(manifest) as { mediaType?: string }).mediaType || "";
    let built: string[];
    if (INDEX_TYPES.includes(mediaType)) {
      built = indexPlatforms(manifest);
    } else {
      const cfg = (JSON.parse(manifest) as { config: { digest: string } }).config;
      built = [configPlatform(readFileSync(blobPath(layout, cfg.digest), "utf8"))];
    }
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

async function nixImages(core: Ctx["core"], exec: Ctx["exec"], md: string[]): Promise<void> {
  const dir = process.env.NIX_IMAGES_DIR || "";
  const tars = existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith(".tar")).sort() : [];
  if (!tars.length) throw new Error(`no image archives in ${dir || "(NIX_IMAGES_DIR unset)"}: did the nix-image jobs run and upload them?`);
  const images: NixImage[] = [];
  for (const t of tars) {
    const archive = join(dir, t);
    const platform = archivePlatform(archive);
    const digest = (await exec.getExecOutput("crane", ["digest", "--tarball", archive], { silent: true })).stdout.trim();
    if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`crane digest --tarball ${t} printed '${digest}'`);
    images.push({ archive, platform, digest });
  }
  const built = images.map((i) => i.platform);
  if (new Set(built).size !== built.length) throw new Error(`two archives for the same platform: ${built.join(", ")}`);
  const requested = parsePlatforms(process.env.PLATFORMS || "");
  const { missing, extra } = platformDiff(requested, built);
  md.push("| Platform | Archive | Manifest digest |", "|---|---|---|",
    ...images.map((i) => `| \`${i.platform}\` | \`${i.archive.split("/").pop()}\` | \`${i.digest}\` |`), "");
  if (missing.length) throw new Error(`no nix image for ${missing.join(", ")} (built: ${built.join(", ")})`);
  if (extra.length) core.warning(`nix images for ${extra.join(", ")} were built but are not in the platforms input`);
  core.setOutput("images", JSON.stringify(images));
  core.setOutput("platforms", built.join(","));
  core.setOutput("media-type", "application/vnd.oci.image.index.v1+json");
}
