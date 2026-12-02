// 💬 oci comment — the sticky "OCI image metadata" PR comment (one per image: the marker carries the
// image-name-suffix) and the matching run-summary section. Updated in place on every run.
//   pr    the PR's preview image (pr-build)
//   ref   a merged PR's ref build (ref-build, only when COMMENT_ENABLED=true)
//   slsa  the same comment with the provenance verdict (slsa-report, merged PR ref builds)
//
// env: MODE, PR_NUMBER, IMAGE, DIGEST, TAGS (newline list), IMAGE_SUFFIX, BUILDER, TARGET, PLATFORMS,
//      REF_NAME (ref/slsa), SUBJECT, VERIFIED, ATTESTED_BY, STATUS, SLSA_REPORT (slsa)
import { commentMarker, metaCommentBody, provenanceCell } from "./lib.ts";
import type { Ctx } from "./types.ts";

export default async function run({ core, github, context }: Ctx): Promise<void> {
  const e = process.env;
  const mode = e.MODE || "pr";
  const tags = (e.TAGS || "").split(/\r?\n/).map((t) => t.trim()).filter(Boolean);
  const body = metaCommentBody({
    marker: commentMarker(e.IMAGE_SUFFIX || ""),
    heading: tags[0] || e.IMAGE || "",
    image: e.IMAGE || "",
    digest: e.DIGEST || "",
    tags,
    builder: e.BUILDER || "",
    target: e.TARGET || "",
    platforms: (e.PLATFORMS || "").split(",").filter(Boolean),
    ref: mode === "pr" ? undefined : e.REF_NAME,
    subject: mode === "slsa" ? e.SUBJECT : undefined,
    provenance: mode === "slsa" ? provenanceCell(e.VERIFIED || "", e.ATTESTED_BY || "", e.STATUS || "") : undefined,
    runUrl: `${context.serverUrl}/${context.repo.owner}/${context.repo.repo}/actions/runs/${context.runId}`,
    extra: mode === "slsa" ? e.SLSA_REPORT || "" : undefined,
  });
  await core.summary.addRaw(body.replace(/^<!--.*-->\n/, ""), true).write();

  const issue_number = Number(e.PR_NUMBER);
  if (!Number.isInteger(issue_number) || issue_number <= 0) {
    core.setFailed(`invalid pull request number '${e.PR_NUMBER}'`);
    return;
  }
  const { owner, repo } = context.repo;
  const marker = commentMarker(e.IMAGE_SUFFIX || "");
  const comments = await github.paginate(github.rest.issues.listComments, { owner, repo, issue_number, per_page: 100 });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const previous = comments.find((c: any) => c.user?.type === "Bot" && c.body?.includes(marker));
  if (previous) await github.rest.issues.updateComment({ owner, repo, comment_id: previous.id, body });
  else await github.rest.issues.createComment({ owner, repo, issue_number, body });
  core.info(`${previous ? "updated" : "added"} the image metadata comment on #${issue_number}`);
}
