// 🗑️ helm chart pr-delete — deletes the PR's chart PACKAGE (<namespace minus owner>/pr/<N>/<chart>) when the PR
// closes. Same contract as docker-multiarch-cicd.yaml's pr-delete: a 404 is accepted only as "this PR pushed no
// chart (or it is already gone)", anything else fails. Release and branch versions live in a different package
// (<namespace>/<chart>), so this can never delete one.
// Credential: the caller repo's GITHUB_TOKEN (the PR build pushed the package with it, so the repo has Admin on
// it); the caller must grant `packages: write`.
//
// env: PACKAGE_OWNER, PACKAGE_NAME (vars.ts, delete mode)
import { packageUrl } from "./lib.ts";
import type { Ctx } from "./types.ts";

export default async function run({ core, github, context }: Ctx): Promise<void> {
  const owner = process.env.PACKAGE_OWNER || "";
  const name = process.env.PACKAGE_NAME || "";
  const pr = context.payload.pull_request;
  const md = ["## 🗑️ Delete the PR's Helm chart package", "", `- Package: [\`${owner}/${name}\`](${packageUrl(owner, name)})`,
    `- PR: #${pr?.number} (merged: ${pr?.merged})`, "- Credential: GITHUB_TOKEN", ""];
  try {
    if (!owner || !/\/pr\/\d+\//.test(`/${name}`)) throw new Error(`refusing to delete '${owner}/${name}': not a PR chart package`);
    const params = { package_type: "container", package_name: name };
    const isOrg = context.payload.repository?.owner?.type === "Organization" && owner.toLowerCase() === String(context.repo.owner).toLowerCase();
    if (isOrg) await github.rest.packages.deletePackageForOrg({ org: owner, ...params });
    else await github.rest.packages.deletePackageForUser({ username: owner, ...params });
    md.push(`Deleted package \`${name}\`.`);
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status === 404) {
      core.warning(`chart package ${owner}/${name} not found: the PR pushed no chart, or it was already deleted.`);
      md.push(`Package \`${name}\` not found (no chart was pushed for this PR, or already deleted).`);
    } else {
      md.push(`FAILED: ${status ? `HTTP ${status}` : ""} ${(err as Error).message}. A 403 means this repo's GITHUB_TOKEN has no Admin on the package (package settings → Manage Actions access), or the caller did not grant packages: write.`);
      core.setFailed(`Failed to delete chart package ${owner}/${name}: ${status ? `HTTP ${status} ` : ""}${(err as Error).message}`);
    }
  } finally {
    await core.summary.addRaw(md.join("\n"), true).write();
  }
}
