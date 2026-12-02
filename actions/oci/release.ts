// 📝 oci release — the GitHub Release of a tag build, in two moves (as in docker-multiarch-cicd.yaml):
//   prepare  (github-release job) find the release of the tag, or create a DRAFT with generated notes
//   publish  (slsa-report job, only when provenance verified) add/replace the SLSA section, publish it
//
// env: MODE (prepare | publish), TAG_NAME; publish also RELEASE_ID, RELEASE_URL, IMAGE, DIGEST, SUBJECT, SLSA_REPORT
// outputs (prepare): release_id, release_url, release_created, release_draft, release_prerelease, tag_name
import { isPrerelease, packageUrl, withSlsaSection } from "./lib.ts";
import type { Ctx } from "./types.ts";

export default async function run({ core, github, context }: Ctx): Promise<void> {
  const e = process.env;
  const { owner, repo } = context.repo;
  const tag = e.TAG_NAME || "";
  if (!tag) {
    core.setFailed("no tag: the release-build job did not provide an effective_ref");
    return;
  }
  if ((e.MODE || "prepare") === "prepare") {
    let release;
    let created = false;
    try {
      release = (await github.rest.repos.getReleaseByTag({ owner, repo, tag })).data;
      core.info(`found the GitHub Release of ${tag}: ${release.html_url}`);
    } catch (err) {
      if ((err as { status?: number }).status !== 404) throw err;
      release = (await github.rest.repos.createRelease({ owner, repo, tag_name: tag, name: tag, draft: true,
        prerelease: isPrerelease(tag), generate_release_notes: true })).data;
      created = true;
      core.notice(`created a draft GitHub Release for ${tag}: ${release.html_url}`);
    }
    const out: Record<string, string> = { release_id: String(release.id), release_url: release.html_url, release_created: String(created),
      release_draft: String(release.draft), release_prerelease: String(release.prerelease), tag_name: release.tag_name };
    for (const [k, v] of Object.entries(out)) core.setOutput(k, v);
    await core.summary.addRaw(["## 📝 GitHub Release prepared", "", "| Property | Value |", "|---|---|",
      `| Tag | \`${out.tag_name}\` |`, `| Release ID | \`${out.release_id}\` |`, `| Created by this run | \`${out.release_created}\` |`,
      `| Draft | \`${out.release_draft}\` |`, `| Prerelease | \`${out.release_prerelease}\` |`, `| Release | [View GitHub Release](${out.release_url}) |`, ""].join("\n"), true).write();
    return;
  }

  const releaseId = Number(e.RELEASE_ID);
  if (!Number.isInteger(releaseId) || releaseId <= 0) {
    core.setFailed(`invalid GitHub Release ID '${e.RELEASE_ID}'`);
    return;
  }
  const release = (await github.rest.repos.getRelease({ owner, repo, release_id: releaseId })).data;
  if (release.tag_name !== tag) {
    core.setFailed(`the prepared release's tag ${release.tag_name} is not the verified tag ${tag}`);
    return;
  }
  const repoUrl = `${context.serverUrl}/${owner}/${repo}`;
  const section = ["## 🛡️ SLSA verification", "", "| Property | Value |", "|---|---|", "| Status | ✅ Verified |",
    `| Tag | [\`${tag}\`](${repoUrl}/releases/tag/${encodeURIComponent(tag)}) |`,
    `| Container package | [\`${e.IMAGE}\`](${packageUrl(e.IMAGE || "")}) |`, `| Digest | \`${e.DIGEST}\` |`, `| Subject | \`${e.SUBJECT}\` |`,
    `| Workflow run | [View verification run](${repoUrl}/actions/runs/${context.runId}) |`, "", e.SLSA_REPORT || ""].join("\n");
  await github.rest.repos.updateRelease({ owner, repo, release_id: releaseId, body: withSlsaSection(release.body || "", section), draft: false });
  core.notice(`published the verified release ${tag}: ${e.RELEASE_URL || release.html_url}`);
  await core.summary.addRaw(`## 📝 GitHub Release published\n\n[${tag}](${e.RELEASE_URL || release.html_url}) — SLSA section added, draft cleared.\n`, true).write();
}
