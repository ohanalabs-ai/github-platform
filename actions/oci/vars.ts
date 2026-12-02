// 🧭 oci vars — the image name and tags one job of oci-build-cicd.yaml publishes (lib.ts has the schemes).
// Also the first gate: an unsupported `builder` fails here, before anything is downloaded or built.
//
// env: MODE (pr | ref | release), BUILDER, REGISTRY, IMAGE_SUFFIX, PUSH_LATEST ("true" on release builds)
// outputs (all modes): image_base, push_base, tags (newline list, first = the headline tag), image_tag,
//   short_sha, effective_ref, effective_sha, image_suffix, image_description
//   pr: pr, full_sha, head_sha · ref: pr_number, comment_enabled · release: tag, sha, dockerhub_repo
import { builderProblem, dockerhubRepo, imageBase, normalizeSuffix, prTags, refTags, releaseTags } from "./lib.ts";
import type { Ctx } from "./types.ts";

export default async function run({ core, context }: Ctx): Promise<void> {
  const out: Record<string, string> = {};
  const md: string[] = [];
  try {
    const problem = builderProblem(process.env.BUILDER || "");
    if (problem) throw new Error(problem);
    const mode = process.env.MODE || "";
    const repository = process.env.GITHUB_REPOSITORY || `${context.repo.owner}/${context.repo.repo}`;
    const suffix = normalizeSuffix(process.env.IMAGE_SUFFIX || "");
    const base = imageBase(process.env.REGISTRY || "ghcr.io", repository, suffix);
    const sha = process.env.GITHUB_SHA || context.sha;
    out.image_base = base;
    out.image_suffix = suffix;

    if (mode === "pr") {
      const pr = Number(context.payload.pull_request?.number);
      const head = String(context.payload.pull_request?.head?.sha || "");
      // On pull_request GITHUB_SHA is GitHub's test MERGE commit; head-<sha> serves consumers that only know
      // the PR head (e.g. the Argo CD ApplicationSet PullRequest generator, {{head_sha}}).
      const { prBase, tags } = prTags(base, pr, sha, head);
      Object.assign(out, { pr: String(pr), full_sha: sha, head_sha: head, short_sha: sha.slice(0, 7), push_base: prBase,
        tags: tags.join("\n"), image_tag: tags[0], effective_ref: String(context.payload.pull_request?.head?.ref || ""),
        effective_sha: sha, image_description: `PR build for #${pr}` });
    } else if (mode === "ref") {
      const merged = context.eventName === "pull_request";
      const ref = merged ? String(context.payload.pull_request.base.ref) : String(process.env.GITHUB_REF_NAME || "");
      const effSha = merged ? String(context.payload.pull_request.merge_commit_sha || sha) : sha;
      const prNumber = merged ? String(context.payload.pull_request.number) : "";
      const { imageTag, tags } = refTags(base, ref, effSha);
      Object.assign(out, { effective_ref: ref, effective_sha: effSha, short_sha: effSha.slice(0, 7), push_base: base,
        tags: tags.join("\n"), image_tag: imageTag, pr_number: prNumber, comment_enabled: merged ? "true" : "false",
        image_description: merged ? `Ref build for merged PR #${prNumber} to ${ref}` : `Ref build for ${process.env.GITHUB_REF_TYPE} ${ref}` });
    } else if (mode === "release") {
      const tag = String(process.env.GITHUB_REF_NAME || "");
      const tags = releaseTags(base, tag, sha, process.env.PUSH_LATEST === "true");
      Object.assign(out, { tag, sha, short_sha: sha.slice(0, 7), effective_ref: tag, effective_sha: sha, push_base: base,
        tags: tags.join("\n"), image_tag: tags[0], dockerhub_repo: dockerhubRepo(repository, suffix),
        image_description: `Release build for tag ${tag}` });
    } else {
      throw new Error(`MODE must be pr, ref or release (got '${mode}')`);
    }
    for (const [k, v] of Object.entries(out)) core.setOutput(k, v);
    md.push(`### 🧭 Image name and tags (${mode} build)`, "", "| Property | Value |", "|---|---|",
      `| Builder | \`${process.env.BUILDER}\` |`, `| Image | \`${out.push_base}\` |`, `| Ref | \`${out.effective_ref}\` |`,
      `| Commit | \`${out.effective_sha}\` |`, `| Description | ${out.image_description} |`, "", "Tags:", "```", out.tags, "```", "");
  } catch (e) {
    md.push(`### 🧭 Image name and tags`, "", `❌ ${(e as Error).message}`, "");
    core.setFailed((e as Error).message);
  } finally {
    await core.summary.addRaw(md.join("\n"), true).write();
  }
}
