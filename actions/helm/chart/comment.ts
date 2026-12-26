// 💬 helm chart comment — the sticky "Helm chart" PR comment (one per chart: the marker carries the chart name)
// and the matching run-summary section. Updated in place on every PR run.
//
// env: PR_NUMBER, MODE, CHART_NAME, CHART_VERSION, CHART_REF, DIGEST, TGZ_SHA256, ATTEST_MODE, PACKAGE_OWNER,
//      PACKAGE_NAME
import { commentMarker, metaCommentBody, packageUrl, provenanceCell } from "./lib.ts";
import type { Mode } from "./lib.ts";
import type { Ctx } from "./types.ts";

export default async function run({ core, github, context }: Ctx): Promise<void> {
  const e = process.env;
  const chart = e.CHART_NAME || "";
  const body = metaCommentBody({
    chart, version: e.CHART_VERSION || "", ref: e.CHART_REF || "", digest: e.DIGEST || "", tgzSha256: e.TGZ_SHA256 || "",
    mode: (e.MODE || "pr") as Mode, provenance: provenanceCell(e.ATTEST_MODE || ""),
    packageLink: packageUrl(e.PACKAGE_OWNER || "", e.PACKAGE_NAME || ""),
    runUrl: `${context.serverUrl}/${context.repo.owner}/${context.repo.repo}/actions/runs/${context.runId}`,
  });
  await core.summary.addRaw(body.replace(/^<!--.*-->\n/, ""), true).write();
  const issue_number = Number(e.PR_NUMBER);
  if (!Number.isInteger(issue_number) || issue_number <= 0) return;
  const { owner, repo } = context.repo;
  const marker = commentMarker(chart);
  const comments = await github.paginate(github.rest.issues.listComments, { owner, repo, issue_number, per_page: 100 });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const previous = comments.find((c: any) => c.user?.type === "Bot" && c.body?.includes(marker));
  if (previous) await github.rest.issues.updateComment({ owner, repo, comment_id: previous.id, body });
  else await github.rest.issues.createComment({ owner, repo, issue_number, body });
  core.info(`${previous ? "updated" : "added"} the Helm chart comment on #${issue_number}`);
}
