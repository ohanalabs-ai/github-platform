// ⬇️ Install the Artifact Keeper CLI (`ak`) from its GitHub release, checked against a sha256 pinned in THIS file
// (the actions/docker/image-security/install.ts pattern). Never the upstream `curl … | sh` installer from `main`.
// A new version is a reviewed edit here: the digests come from the release's asset list
// (`gh release view vX.Y.Z -R artifact-keeper/artifact-keeper-cli --json assets`).
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { arch as osArch, tmpdir } from "node:os";
import type { Ctx } from "./types.ts";

export const DEFAULT_VERSION = "1.12.0";
export const PINS: Record<string, Record<string, string>> = {
  "1.12.0": {
    amd64: "cc8d7e2a480c207cf6e4489467fe258b16741fb50c3933798996b942c3cadefb",
    arm64: "559d0897132bc0cf610916ac7b0ef477a7ffe2450d54157f7cf92274fb30736b",
  },
};

export const assetUrl = (version: string, arch: string): string =>
  `https://github.com/artifact-keeper/artifact-keeper-cli/releases/download/v${version}/ak-linux-${arch}`;

export function runnerArch(a: string): string {
  return a === "x64" ? "amd64" : a === "arm64" ? "arm64" : "";
}

async function download(url: string): Promise<Buffer> {
  let last: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { redirect: "follow" });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

export default async function run({ core, exec }: Ctx): Promise<void> {
  const version = (process.env.AK_VERSION || DEFAULT_VERSION).replace(/^v/, "");
  const arch = runnerArch(osArch());
  if (!arch) return core.setFailed(`unsupported runner arch ${osArch()}`);
  const want = PINS[version]?.[arch];
  if (!want) return core.setFailed(`ak ${version} is not pinned for ${arch} in install.ts (pinned: ${Object.keys(PINS).join(", ")})`);
  const url = assetUrl(version, arch);
  const body = await download(url);
  const got = createHash("sha256").update(body).digest("hex");
  if (got !== want) return core.setFailed(`ak checksum mismatch for ${url}: got ${got}, pinned ${want}`);
  const binDir = join(process.env.RUNNER_TEMP || tmpdir(), "artifactkeeper-bin");
  mkdirSync(binDir, { recursive: true });
  const bin = join(binDir, "ak");
  writeFileSync(bin, body);
  chmodSync(bin, 0o755);
  core.addPath(binDir);
  await exec.exec(bin, ["--version"]);
  core.setOutput("version", version);
  core.setOutput("path", bin);
}
