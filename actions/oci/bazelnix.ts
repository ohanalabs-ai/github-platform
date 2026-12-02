// 🧩 oci bazel-nix — builder: bazel-nix, one platform (the bazel-nix-image matrix job; UNTRUSTED tier:
// contents/packages read only, no OIDC). Bazel with Nix toolchains (rules_nixpkgs) builds for the HOST only, so
// each leg runs on a native runner and builds the repo's rules_oci `oci_image` (bazel-image-target) without
// --platforms. The leg hands over, per the IMAGES contract (DESIGN-bazel-build-coverage.md §5.1):
//   OUT_DIR/<arch>/            the image's OCI layout (blobs dereferenced: Bazel's outputs are symlinks)
//   OUT_DIR/build-<arch>.json  {mode: "bazel-nix", images: [{layout: "<arch>", platform, digest}]}
// The trusted build job re-checks both (§5.3: digest = layout root, platform = config) and pushes by digest.
//
// Bazel runs with an allowlisted environment (§6.2): PATH, HOME, USER, TMPDIR, LANG, USE_BAZEL_VERSION,
// BAZELISK_*, plus NIX_* (rules_nixpkgs runs nix-build, which needs the installer's NIX_SSL_CERT_FILE etc.),
// and `bazel shutdown` runs afterwards, because the server outlives the build.
//
// env: PLATFORM, PLATFORMS, CONTEXT, TARGET, BAZEL_ARGS, BAZEL_CACHE_ROOT, OUT_DIR
// outputs: build ("true" when this leg's platform is requested), digest, dir (OUT_DIR)
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { NIX_PLATFORMS, nixUnsupported, normalizePlatform, parsePlatforms } from "./lib.ts";
import { bazelFlags, inspectLayout, layoutPathFrom } from "./build.ts";
import type { Ctx } from "./types.ts";

const ENV_ALLOW = /^(PATH|HOME|USER|TMPDIR|LANG|USE_BAZEL_VERSION|BAZELISK_[A-Z0-9_]+|NIX_[A-Z0-9_]+)$/;

/** The environment Bazel sees: the allowlist only (no GITHUB_TOKEN, no ACTIONS_* runtime tokens). */
export function scrubbedEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && ENV_ALLOW.test(k)) out[k] = v;
  return out;
}

/** The build.json claim of one leg (relative paths, §5.1). */
export function legClaim(arch: string, platform: string, digest: string): { mode: string; images: Array<{ layout: string; platform: string; digest: string }> } {
  return { mode: "bazel-nix", images: [{ layout: arch, platform, digest }] };
}

export default async function run({ core, exec }: Ctx): Promise<void> {
  const platform = process.env.PLATFORM || "";
  const target = process.env.TARGET || "//:image";
  const md = [`## 🧩 bazel-nix build (${platform})`, ""];
  const context = resolve(process.env.CONTEXT || ".");
  const env = scrubbedEnv(process.env);
  let started = false;
  try {
    const requested = parsePlatforms(process.env.PLATFORMS || "");
    const bad = nixUnsupported(requested);
    if (bad.length) throw new Error(`builder: bazel-nix builds ${Object.keys(NIX_PLATFORMS).join(", ")} (one native runner each); not ${bad.join(", ")}`);
    if (!requested.map(normalizePlatform).includes(normalizePlatform(platform))) {
      core.setOutput("build", "false");
      md.push(`Skipped: ${platform} is not in the platforms input (${requested.join(", ")}).`, "");
      return;
    }
    for (const f of ["MODULE.bazel", "flake.lock"]) {
      if (!existsSync(join(context, f))) throw new Error(`no ${f} in ${context}: the context input must be the Bazel module root with the flake.lock rules_nixpkgs reads`);
    }
    const hasLock = existsSync(join(context, "MODULE.bazel.lock"));
    if (!hasLock) core.warning(`no MODULE.bazel.lock in ${context}: module resolution is not locked. Commit it.`);
    const flags = [...bazelFlags(process.env.BAZEL_CACHE_ROOT || join(process.env.HOME || "/tmp", ".cache", "oci-bazel"), hasLock, process.env.BAZEL_ARGS || ""),
      "--nostamp", ...(process.env.GITHUB_EVENT_NAME === "pull_request" ? ["--noremote_upload_local_results"] : [])];
    md.push(`\`bazel build ${flags.join(" ")} -- ${target}\` in \`${process.env.CONTEXT || "."}\` (host = ${platform}; Nix toolchains)`, "");
    started = true;
    await exec.exec("bazel", ["build", ...flags, "--", target], { cwd: context, env });
    const files = await exec.getExecOutput("bazel", ["cquery", ...flags, "--output=files", "--", target], { cwd: context, env, silent: true });
    const rel = layoutPathFrom(files.stdout, target);
    const execRoot = (await exec.getExecOutput("bazel", ["info", ...flags, "execution_root"], { cwd: context, env, silent: true })).stdout.trim();
    const layout = isAbsolute(rel) ? rel : join(execRoot, rel);
    const got = inspectLayout(layout);
    if (got.isIndex) throw new Error(`${target} is an image index: builder bazel-nix builds ONE host-platform oci_image per leg (the workflow writes the index)`);
    if (normalizePlatform(got.platforms[0]) !== normalizePlatform(platform)) {
      throw new Error(`${target} built a ${got.platforms[0]} image on the ${platform} runner (its architecture must follow the host, e.g. select() on @platforms//cpu)`);
    }
    const arch = NIX_PLATFORMS[normalizePlatform(platform)].arch;
    const outDir = process.env.OUT_DIR || join(process.env.RUNNER_TEMP || "/tmp", "oci-bazelnix");
    mkdirSync(outDir, { recursive: true });
    cpSync(layout, join(outDir, arch), { recursive: true, dereference: true });
    const again = inspectLayout(join(outDir, arch));
    if (again.digest !== got.digest) throw new Error(`the copied layout's digest ${again.digest} differs from Bazel's ${got.digest}`);
    writeFileSync(join(outDir, `build-${arch}.json`), JSON.stringify(legClaim(arch, got.platforms[0], got.digest)));
    core.setOutput("build", "true");
    core.setOutput("digest", got.digest);
    core.setOutput("dir", outDir);
    md.push("| Property | Value |", "|---|---|", `| Target | \`${target}\` |`, `| Platform | \`${got.platforms[0]}\` |`, `| Digest | \`${got.digest}\` |`, "");
  } catch (e) {
    md.push(`❌ ${(e as Error).message}`, "");
    core.setFailed((e as Error).message);
  } finally {
    if (started) await exec.exec("bazel", ["shutdown"], { cwd: context, env, ignoreReturnCode: true });
    await core.summary.addRaw(md.join("\n"), true).write();
  }
}
