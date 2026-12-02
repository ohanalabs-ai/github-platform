// 🐋 oci dockerhub — optional release mirror (tag builds only): copies the released GHCR digest to
// docker.io/<owner>/<repo>[-<suffix>]:<tag> and :<tag>-<sha7> with `crane copy` (no rebuild, same digest).
// Skipped, with a summary line, when no Docker Hub username + token were passed. The token goes to
// `crane auth login --password-stdin`, never on argv.
//
// env: DH_USERNAME, DH_TOKEN, DH_REGISTRY (default docker.io), SRC (<ghcr image>@<digest>), DH_REPO, TAG, SHORT_SHA
import type { Ctx } from "./types.ts";

export default async function run({ core, exec }: Ctx): Promise<void> {
  const e = process.env;
  const md = ["### 🐋 Docker Hub mirror", ""];
  try {
    if (!e.DH_USERNAME || !e.DH_TOKEN) {
      md.push("Skipped: no `dockerhub-registry-username` / `dockerhub-registry-token` passed.");
      return;
    }
    core.setSecret(e.DH_TOKEN);
    const registry = e.DH_REGISTRY || "docker.io";
    await exec.exec("crane", ["auth", "login", registry, "-u", e.DH_USERNAME, "--password-stdin"], { input: Buffer.from(e.DH_TOKEN, "utf8") });
    const dst = `docker.io/${e.DH_REPO}`;
    await exec.exec("crane", ["copy", e.SRC || "", `${dst}:${e.TAG}`]);
    await exec.exec("crane", ["tag", `${dst}:${e.TAG}`, `${e.TAG}-${e.SHORT_SHA}`]);
    md.push(`Copied \`${e.SRC}\` to \`${dst}:${e.TAG}\` and \`${dst}:${e.TAG}-${e.SHORT_SHA}\`.`);
  } catch (err) {
    md.push(`❌ ${(err as Error).message}`);
    core.setFailed((err as Error).message);
  } finally {
    await core.summary.addRaw(md.join("\n") + "\n", true).write();
  }
}
