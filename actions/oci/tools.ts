// 🔧 oci tools — installs the pinned build/push toolchain of oci-build-cicd.yaml on the runner:
//   crane (pushes the image, every builder) and, for builder: bazel, bazelisk (launches the Bazel version the
//   repo's .bazelversion names) for builder: bazel and bazel-nix. Nix comes from the pinned installer step
//   of the nix-image / bazel-nix-image jobs.
// Every download is pinned by version AND SHA-256 (the tables below), retried, and fails at the fetch with
// an ::error — never three steps later at a missing binary (github-actions-cicd skill, toolchain lessons).
// Bazel itself is downloaded by bazelisk; BAZELISK_VERIFY_SHA256 makes bazelisk check it against the
// pinned checksum (or, for a version not in BAZEL_SHA256, the checksum Bazel publishes next to the release).
//
// Licences (license.spdx_id of each GitHub repo, checked 2026-12-01): bazelbuild/bazel Apache-2.0,
// bazelbuild/bazelisk Apache-2.0, google/go-containerregistry (crane) Apache-2.0.
//
// env: BUILDER (bazel | nix | bazel-nix), TOOLS_MODE (crane-only: crane alone), CONTEXT (directory with MODULE.bazel and .bazelversion),
//      BAZEL_CACHE_ROOT (directory for bazelisk downloads, the disk cache and the repository cache)
// outputs: bazel-version, bazelisk-version, crane-version, bazel-cache-root
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { builderProblem } from "./lib.ts";
import type { Ctx } from "./types.ts";

export type Arch = "amd64" | "arm64";

export const BAZELISK = {
  version: "v1.31.0",
  url: (a: Arch) => `https://github.com/bazelbuild/bazelisk/releases/download/v1.31.0/bazelisk-linux-${a}`,
  sha256: {
    amd64: "37c6c243a5a0d2cb6a16a74012c108c47ae9eb5c0455251881e66e7f393a4ce1",
    arm64: "202bd85dfd6b427187ffa0cf4892dbae7796ddd37a66f69c75519260492c4aaf",
  } as Record<Arch, string>,
};

export const CRANE = {
  version: "v0.22.1",
  url: (a: Arch) => `https://github.com/google/go-containerregistry/releases/download/v0.22.1/go-containerregistry_Linux_${a === "amd64" ? "x86_64" : "arm64"}.tar.gz`,
  sha256: {
    amd64: "0ab7a1d6932a213aed964ce97666c3077fe691c8606413674a8b3e0b9ec4cda0",
    arm64: "898c0cff975f898a33e8c4580bdafb0e7c02c7faa33374e946762f97c4ab7110",
  } as Record<Arch, string>,
};

/** Pinned checksums of the Bazel binaries bazelisk downloads (bazel-<v>-linux-<x86_64|arm64>). */
export const BAZEL_SHA256: Record<string, Record<Arch, string>> = {
  "7.7.3": {
    amd64: "17d58f0c453926786a5aada8585b99b9c8ccd4a6faef3471af08515d78005135",
    arm64: "255f6bf74f62c46cd9adc59bc08bd9d5eeb1cf2fd11db413aa343e948b7a5b0a",
  },
  "9.3.3": {
    amd64: "24f30faa845410547a4fdeaa8d083e2eb9e95438b996ca76a0102ff8ef171334",
    arm64: "41349440c343005f0531ad128df3d3da58e39d5b50bda3eb495e186c2e0bd23b",
  },
};

/** Used only when the repo has no .bazelversion (a warning says so). */
export const DEFAULT_BAZEL = "9.3.3";

export function runnerArch(nodeArch: string): Arch {
  if (nodeArch === "x64") return "amd64";
  if (nodeArch === "arm64") return "arm64";
  throw new Error(`unsupported runner architecture '${nodeArch}' (oci-build-cicd.yaml supports x64 and arm64 Linux runners)`);
}

/**
 * The exact Bazel version a .bazelversion names. Only an exact release (7.7.3, 9.3.3rc1) is accepted:
 * `latest`, `7.x` or a fork prefix would make the build depend on the day it ran, and leave nothing to pin.
 */
export function bazelVersionFrom(text: string | null): { version: string; source: string } {
  if (text === null) return { version: DEFAULT_BAZEL, source: `default (${DEFAULT_BAZEL}; the repo has no .bazelversion)` };
  const v = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith("#")) || "";
  if (!/^[0-9]+\.[0-9]+\.[0-9]+(rc[0-9]+)?$/.test(v)) {
    throw new Error(`.bazelversion names '${v}': pin an exact Bazel release (e.g. 7.7.3) so the build is reproducible`);
  }
  return { version: v, source: ".bazelversion" };
}

export function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

/** GET with 3 attempts and a growing pause; throws with the URL and the last status. */
export async function fetchWithRetry(url: string, attempts = 3): Promise<Buffer> {
  let last = "";
  for (let i = 1; i <= attempts; i++) {
    try {
      const r = await fetch(url, { redirect: "follow" });
      if (r.ok) return Buffer.from(await r.arrayBuffer());
      last = `HTTP ${r.status}`;
    } catch (e) {
      last = (e as Error).message;
    }
    if (i < attempts) await new Promise((res) => setTimeout(res, 2000 * i));
  }
  throw new Error(`download failed after ${attempts} attempts: ${url} (${last})`);
}

export async function fetchPinned(url: string, want: string): Promise<Buffer> {
  const buf = await fetchWithRetry(url);
  const got = sha256(buf);
  if (got !== want) throw new Error(`checksum mismatch for ${url}: got sha256 ${got}, pinned ${want}`);
  return buf;
}

export default async function run({ core, exec }: Ctx): Promise<void> {
  const md: string[] = ["## 🔧 OCI build toolchain", ""];
  try {
    const problem = builderProblem(process.env.BUILDER || "");
    if (problem) throw new Error(problem);
    const arch = runnerArch(process.arch);
    const context = process.env.CONTEXT || ".";
    const cacheRoot = process.env.BAZEL_CACHE_ROOT || join(process.env.HOME || "/tmp", ".cache", "oci-bazel");
    const bin = join(process.env.RUNNER_TEMP || "/tmp", "oci-tools", "bin");
    mkdirSync(bin, { recursive: true });
    mkdirSync(cacheRoot, { recursive: true });

    // crane, from the go-containerregistry release tarball (every builder pushes with it)
    const tgz = join(process.env.RUNNER_TEMP || "/tmp", "go-containerregistry.tar.gz");
    writeFileSync(tgz, await fetchPinned(CRANE.url(arch), CRANE.sha256[arch]));
    await exec.exec("tar", ["-xzf", tgz, "-C", bin, "crane"]);
    core.addPath(bin);
    const cv = await exec.getExecOutput("crane", ["version"], { silent: true });
    core.setOutput("crane-version", CRANE.version);
    const rows = [`| crane | \`${cv.stdout.trim()}\` (linux-${arch}) | sha256 \`${CRANE.sha256[arch].slice(0, 12)}…\` pinned |`];

    // TOOLS_MODE=crane-only: the trusted push jobs of nix / bazel-nix (DESIGN-bazel-build-coverage.md §5.3) — no Bazel,
    // and no checkout of the repo to read a .bazelversion from.
    const craneOnly = process.env.TOOLS_MODE === "crane-only";
    if (!craneOnly && (process.env.BUILDER === "bazel" || process.env.BUILDER === "bazel-nix")) {
      // bazelisk, installed as both `bazelisk` and `bazel`
      const bz = await fetchPinned(BAZELISK.url(arch), BAZELISK.sha256[arch]);
      for (const n of ["bazelisk", "bazel"]) {
        writeFileSync(join(bin, n), bz);
        chmodSync(join(bin, n), 0o755);
      }
      // the Bazel version, and the checksum bazelisk must verify it against
      const vfile = join(context, ".bazelversion");
      const { version, source } = bazelVersionFrom(existsSync(vfile) ? readFileSync(vfile, "utf8") : null);
      if (source !== ".bazelversion") core.warning(`no ${vfile}: building with Bazel ${version}. Commit a .bazelversion to pin it.`);
      let bazelSha = BAZEL_SHA256[version]?.[arch] || "";
      let shaSource = "pinned in actions/oci/tools.ts";
      if (!bazelSha) {
        const asset = `bazel-${version}-linux-${arch === "amd64" ? "x86_64" : "arm64"}`;
        const txt = (await fetchWithRetry(`https://github.com/bazelbuild/bazel/releases/download/${version}/${asset}.sha256`)).toString("utf8");
        bazelSha = (txt.trim().split(/\s+/)[0] || "").toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(bazelSha)) throw new Error(`no usable checksum published for ${asset}`);
        shaSource = "published with the Bazel release (not pinned here: add it to BAZEL_SHA256)";
        core.warning(`Bazel ${version} is not in the pinned checksum table; verifying it against the checksum published with the release.`);
      }
      core.exportVariable("USE_BAZEL_VERSION", version);
      core.exportVariable("BAZELISK_VERIFY_SHA256", bazelSha);
      core.exportVariable("BAZELISK_HOME", join(cacheRoot, "bazelisk"));
      const bv = await exec.getExecOutput("bazel", ["--version"], { cwd: context, silent: true });
      core.setOutput("bazel-version", version);
      core.setOutput("bazelisk-version", BAZELISK.version);
      core.setOutput("bazel-cache-root", cacheRoot);
      rows.unshift(`| bazelisk | \`${BAZELISK.version}\` (linux-${arch}) | sha256 \`${BAZELISK.sha256[arch].slice(0, 12)}…\` pinned |`,
        `| bazel | \`${bv.stdout.trim()}\` (from ${source}) | sha256 \`${bazelSha.slice(0, 12)}…\` ${shaSource}, checked by bazelisk |`);
    }
    md.push("| Tool | Version | Integrity |", "|---|---|---|", ...rows, "");
  } catch (e) {
    md.push(`❌ ${(e as Error).message}`, "");
    core.setFailed((e as Error).message);
  } finally {
    await core.summary.addRaw(md.join("\n"), true).write();
  }
}
