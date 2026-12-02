// 🧊 oci nix — builder: nix, one platform (the nix-image matrix job; each leg runs on a native runner, so
// nothing is cross-compiled or emulated). `nix build <attr>` must produce a Docker image ARCHIVE, uncompressed
// (dockerTools.buildLayeredImage / buildImage with `compressor = "none"`): crane pushes it as is. The step
// checks the archive holds one image whose config names this leg's platform, and leaves it at OUT_DIR for
// the upload-artifact step; the build job of the event (pr-build / ref-build / release-build) pushes the
// per-platform images and the index.
//
// env: PLATFORM (this leg, e.g. linux/arm64), PLATFORMS (the requested csv), CONTEXT (directory of
//      flake.nix + flake.lock), NIX_ATTR (installable, default .#image), OUT_DIR
// outputs: build ("true" when this leg's platform is requested), archive (path), store-path, nix-version
import { copyFileSync, existsSync, mkdirSync, openSync, readSync, closeSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { NIX_PLATFORMS, archiveConfigName, configPlatform, nixUnsupported, parsePlatforms } from "./lib.ts";
import { readTarFiles } from "./tar.ts";
import type { Ctx } from "./types.ts";

export function firstBytes(path: string, n = 2): Buffer {
  const fd = openSync(path, "r");
  try {
    const b = Buffer.alloc(n);
    readSync(fd, b, 0, n, 0);
    return b;
  } finally {
    closeSync(fd);
  }
}

/** The platform of a Docker image archive (manifest.json → its config's os/architecture). */
export function archivePlatform(path: string): string {
  const files = readTarFiles(path, (n) => n === "manifest.json" || n.endsWith(".json"));
  const manifest = files.get("manifest.json");
  if (!manifest) throw new Error(`${path} has no manifest.json: not a Docker image archive`);
  const cfgName = archiveConfigName(manifest.toString("utf8")).replace(/^\.\//, "");
  const cfg = files.get(cfgName);
  if (!cfg) throw new Error(`${path}: the config ${cfgName} named by manifest.json is missing`);
  return configPlatform(cfg.toString("utf8"));
}

export default async function run({ core, exec }: Ctx): Promise<void> {
  const platform = process.env.PLATFORM || "";
  const md = [`## 🧊 nix build (${platform})`, ""];
  try {
    const requested = parsePlatforms(process.env.PLATFORMS || "");
    const bad = nixUnsupported(requested);
    if (bad.length) throw new Error(`builder: nix builds ${Object.keys(NIX_PLATFORMS).join(", ")} (one native runner each); not ${bad.join(", ")}`);
    if (!requested.includes(platform)) {
      core.setOutput("build", "false");
      md.push(`Skipped: ${platform} is not in the platforms input (${requested.join(", ")}).`, "");
      return;
    }
    const context = resolve(process.env.CONTEXT || ".");
    if (!existsSync(join(context, "flake.nix"))) throw new Error(`no flake.nix in ${context}: the context input must be the flake's directory`);
    if (!existsSync(join(context, "flake.lock"))) throw new Error(`no flake.lock in ${context}: commit it (nix flake lock) so the build is pinned`);
    const attr = process.env.NIX_ATTR || ".#image";
    const nv = (await exec.getExecOutput("nix", ["--version"], { silent: true })).stdout.trim();
    md.push(`\`nix build ${attr} --no-link --print-out-paths\` in \`${process.env.CONTEXT || "."}\` (${nv}, flake.lock pinned)`, "");
    const r = await exec.getExecOutput("nix", ["build", attr, "--no-link", "--print-out-paths", "--print-build-logs"], { cwd: context });
    const outs = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (outs.length !== 1) throw new Error(`${attr} produced ${outs.length} outputs (${outs.join(", ")}); expected one image archive`);
    const store = outs[0];
    if (!statSync(store).isFile()) throw new Error(`${attr} built ${store}, a directory: expected a Docker image archive (dockerTools.buildLayeredImage)`);
    const magic = firstBytes(store);
    if (magic[0] === 0x1f && magic[1] === 0x8b) {
      throw new Error(`${store} is gzip-compressed: set compressor = "none" on dockerTools.buildLayeredImage so crane can push the archive`);
    }
    const built = archivePlatform(store);
    if (built !== platform) throw new Error(`${attr} built a ${built} image on the ${platform} runner`);
    const outDir = process.env.OUT_DIR || join(process.env.RUNNER_TEMP || "/tmp", "oci-nix");
    mkdirSync(outDir, { recursive: true });
    const archive = join(outDir, `${NIX_PLATFORMS[platform].arch}.tar`);
    copyFileSync(store, archive);
    core.setOutput("build", "true");
    core.setOutput("archive", archive);
    core.setOutput("store-path", store);
    core.setOutput("nix-version", nv);
    md.push("| Property | Value |", "|---|---|", `| Store path | \`${store}\` |`, `| Platform | \`${built}\` |`,
      `| Size | ${(statSync(store).size / 1048576).toFixed(1)} MiB |`, "");
  } catch (e) {
    md.push(`❌ ${(e as Error).message}`, "");
    core.setFailed((e as Error).message);
  } finally {
    await core.summary.addRaw(md.join("\n"), true).write();
  }
}
