// 🗑️ oci pr-delete — deletes the PR preview PACKAGE (<repo>[/<image-name-suffix>]/pr/<N>) when the PR closes.
// Same contract as docker-multiarch-cicd.yaml's pr-delete: the name is derived exactly like vars.ts's PR
// base, a 404 is accepted only as "this PR pushed no image (or it is already gone)", anything else fails.
// Credential: the caller repo's GITHUB_TOKEN (pr-build pushed the package with it, so the repo has Admin
// on it); the caller must grant `packages: write`.
//
// env: IMAGE_SUFFIX
import { normalizeSuffix } from "./lib.ts";
import type { Ctx } from "./types.ts";

export function prPackageName(repo: string, suffix: string, pr: number): string {
  return [repo.toLowerCase(), normalizeSuffix(suffix), "pr", String(pr)].filter(Boolean).join("/");
}

export default async function run({ core, github, context }: Ctx): Promise<void> {
  const { owner, repo } = context.repo;
  const pr = Number(context.payload.pull_request.number);
  const name = prPackageName(repo, process.env.IMAGE_SUFFIX || "", pr);
  const isOrg = context.payload.repository.owner.type === "Organization";
  const params = { package_type: "container", package_name: name };
  const md = ["## 🗑️ Delete the PR's GitHub Container Registry package", "",
    `- Package: \`${owner}/${name}\``, `- PR: #${pr} (merged: ${context.payload.pull_request.merged})`,
    "- Credential: GITHUB_TOKEN", `- Run attempt: ${process.env.GITHUB_RUN_ATTEMPT}`, ""];
  try {
    if (isOrg) await github.rest.packages.deletePackageForOrg({ org: owner, ...params });
    else await github.rest.packages.deletePackageForUser({ username: owner, ...params });
    md.push(`Deleted package \`${name}\`.`);
  } catch (e) {
    const status = (e as { status?: number }).status;
    if (status === 404) {
      core.warning(`GHCR package ${name} not found: the PR pushed no image, or it was already deleted.`);
      md.push(`Package \`${name}\` not found (no image was pushed for this PR, or already deleted).`);
    } else {
      md.push(`FAILED: HTTP ${status} deleting \`${name}\`. A 403 means this repo's GITHUB_TOKEN has no Admin on the package: grant the repository the Admin role on the package (package settings, Manage Actions access) and re-run, and make sure the caller grants packages: write.`);
      core.setFailed(`Failed to delete GHCR package ${name}: HTTP ${status} ${(e as Error).message}`);
    }
  } finally {
    await core.summary.addRaw(md.join("\n"), true).write();
  }
}
