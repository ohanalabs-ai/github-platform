// One sticky PR comment per image: delete this image's previous comment (found by a hidden marker),
// then post the fresh report — the same "recreate" behaviour the marocchino action provided.
// The run URL closes the comment, so a reader can reach the job summary and the artifact.
// `pr-comment-layout: card` (PR_COMMENT_LAYOUT): instead, upsert the `sbom` + `vulnerability-scan` sections of the
// image's ONE card comment (../pr-card/card.ts), keyed by IMAGE_SUFFIX (the build's `image-name-suffix`).
import { readFileSync } from "node:fs";
import type { Ctx } from "./types.ts";
import { parseLayout, writeCardSections } from "../pr-card/card.ts";

/** The comment body: marker, report, run link (https only — anything else is left out). */
export function commentBody(marker: string, report: string, runUrl: string): string {
  const link = /^https:\/\/[^\s<>()|]+$/.test(runUrl) ? `\n\n---\n[Workflow run](${runUrl})\n` : "";
  return `${marker}\n${report.replace(/\n+$/, "")}${link}`;
}

export default async function run({ core, github, context }: Ctx): Promise<void> {
  const pr = context.payload?.pull_request?.number as number | undefined;
  if (!pr) return core.info("not a pull_request run — no comment");
  const marker = `<!-- image-security:${process.env.REPO || ""} -->`;
  const { owner, repo } = context.repo as { owner: string; repo: string };
  const server = process.env.GITHUB_SERVER_URL || "https://github.com";
  const runUrl = process.env.GITHUB_RUN_ID ? `${server}/${owner}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}` : "";
  const { layout, warning } = parseLayout(process.env.PR_COMMENT_LAYOUT);
  if (warning) core.warning(warning);
  if (layout === "card") {
    const link = /^https:\/\/[^\s<>()|]+$/.test(runUrl) ? `\n[Scan run](${runUrl})\n` : "";
    const sbom = readFileSync(process.env.OUT_CARD_SBOM_MD || "image-security-card-sbom.md", "utf8");
    const vulns = readFileSync(process.env.OUT_CARD_VULNS_MD || "image-security-card-vulns.md", "utf8").replace(/\n+$/, "") + "\n" + link;
    const r = await writeCardSections({ github, owner, repo, issue: pr, suffix: process.env.IMAGE_SUFFIX || "", sections: [["sbom", sbom], ["vulnerability-scan", vulns]], info: core.info });
    if (r.trimmed.length) core.warning(`card comment: ${r.trimmed.join(", ")} replaced by a pointer to the run summary (comment size limit)`);
    return core.info(`🛡️ scan sections written to card comment #${r.id} (${r.attempts} attempt(s))`);
  }
  const body = commentBody(marker, readFileSync(process.env.OUT_MD || "image-security-report.md", "utf8"), runUrl);
  const comments = await github.paginate(github.rest.issues.listComments, { owner, repo, issue_number: pr, per_page: 100 });
  for (const c of comments as Array<{ id: number; body?: string }>) {
    if ((c.body || "").startsWith(marker)) await github.rest.issues.deleteComment({ owner, repo, comment_id: c.id });
  }
  await github.rest.issues.createComment({ owner, repo, issue_number: pr, body });
}
