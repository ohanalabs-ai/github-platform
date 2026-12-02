// 📤 oci push — publishes an OCI image layout under the tags vars.ts computed, with crane (pinned by tools.ts).
// The FIRST tag is pushed from the layout; the others are added with `crane tag` (same digest, no re-upload).
// The pushed digest must equal the layout's root digest — the registry holds exactly what was built.
// The registry password goes to `crane auth login --password-stdin`, never on argv; the login is written to
// ~/.docker/config.json, which the attestation / SBOM steps after this one reuse.
//
// env: LAYOUT, DIGEST (the layout's root digest), TAGS (newline list of full refs, one repository),
//      REGISTRY, REGISTRY_USER, REGISTRY_TOKEN
// outputs: digest, image-base (the repository of the tags), subject (<image-base>@<digest>), tags
import type { Ctx } from "./types.ts";

/** Splits a full ref (host/path:tag) into repository and tag. */
export function splitRef(ref: string): { repo: string; tag: string } {
  const at = ref.lastIndexOf(":");
  const slash = ref.lastIndexOf("/");
  if (at <= slash) throw new Error(`'${ref}' has no tag`);
  return { repo: ref.slice(0, at), tag: ref.slice(at + 1) };
}

export function oneRepository(tags: string[]): string {
  const repos = [...new Set(tags.map((t) => splitRef(t).repo))];
  if (repos.length !== 1) throw new Error(`the tags name ${repos.length} repositories (${repos.join(", ")}); expected one`);
  return repos[0];
}

export default async function run({ core, exec }: Ctx): Promise<void> {
  const md: string[] = ["## 📤 Push", ""];
  try {
    const layout = process.env.LAYOUT || "";
    const want = process.env.DIGEST || "";
    const tags = (process.env.TAGS || "").split(/\r?\n/).map((t) => t.trim()).filter(Boolean);
    if (!layout || !want || !tags.length) throw new Error("LAYOUT, DIGEST and TAGS are required");
    const repo = oneRepository(tags);
    const token = process.env.REGISTRY_TOKEN || "";
    if (token) {
      core.setSecret(token);
      await exec.exec("crane", ["auth", "login", process.env.REGISTRY || "ghcr.io", "-u", process.env.REGISTRY_USER || "github-actions", "--password-stdin"],
        { input: Buffer.from(token, "utf8") });
    }
    await exec.exec("crane", ["push", layout, tags[0]]);
    const got = (await exec.getExecOutput("crane", ["digest", tags[0]], { silent: true })).stdout.trim();
    if (got !== want) throw new Error(`the registry reports ${got} for ${tags[0]}, but the layout's digest is ${want}`);
    for (const t of tags.slice(1)) await exec.exec("crane", ["tag", `${repo}@${want}`, splitRef(t).tag]);

    core.setOutput("digest", want);
    core.setOutput("image-base", repo);
    core.setOutput("subject", `${repo}@${want}`);
    core.setOutput("tags", tags.join("\n"));
    md.push("| Property | Value |", "|---|---|", `| Image | \`${repo}\` |`, `| Digest | \`${want}\` |`, "", "Tags:", "```", ...tags, "```", "");
  } catch (e) {
    md.push(`❌ ${(e as Error).message}`, "");
    core.setFailed((e as Error).message);
  } finally {
    await core.summary.addRaw(md.join("\n"), true).write();
  }
}
