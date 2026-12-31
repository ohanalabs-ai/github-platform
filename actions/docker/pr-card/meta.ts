// 🐳 Build metadata PR comment of docker-multiarch-cicd.yaml's pr-build / ref-build ("Comment PR with build metadata").
//
// Was inline JavaScript in the workflow; moved here unchanged for `pr-comment-layout: timeline` — timelineBody() is
// byte-for-byte the old body (marker `<!-- docker-meta[: <raw suffix>] -->`, same update-or-create of the first bot
// comment containing the marker), so open PRs keep updating the same comment. `card` writes the `build` section of
// the image's ONE card comment instead (./card.ts).
//
// Env: KIND (pr | ref), IMAGE, DIGEST, TAGS, LABELS (pr), SHORT_SHA (pr), REF_NAME (ref), PR_NUMBER, IMAGE_SUFFIX,
//      PR_COMMENT_LAYOUT (timeline | card), RUN_URL (card: link to this run).
import type { Ctx } from "../image-security/types.ts";
import { esc } from "../image-security/report.ts";
import { code, fenced, packageUrl as strictPackageUrl } from "../build-attestation/attestation.ts";
import { parseLayout, writeCardSections } from "./card.ts";

export interface MetaInput {
  kind: "pr" | "ref";
  image: string; digest: string; tags: string; labels?: string;
  shortSha?: string; ref?: string;
  suffix: string;
  runUrl?: string;
}

/** The old inline step's package link: lenient on purpose (byte-for-byte compatibility of the timeline comment). */
export function legacyPackageUrl(image: string): string {
  const [, org, pkgPath] = image.match(/ghcr\.io\/([^/]+)\/(.+)/) || [];
  const encoded = pkgPath ? pkgPath.split("/").map(encodeURIComponent).join("%2F") : "";
  return org ? `https://github.com/orgs/${org}/packages/container/package/${encoded}` : image;
}

export const timelineMarker = (suffix: string) => `<!-- docker-meta${suffix ? ": " + suffix : ""} -->`;

/** EXACTLY the body the inline steps wrote (pr-build and ref-build variants). */
export function timelineBody(i: MetaInput): string {
  const marker = timelineMarker(i.suffix);
  const pkg = legacyPackageUrl(i.image);
  if (i.kind === "pr") {
    return [
      marker,
      `## Docker image metadata — \`${i.image}:${i.shortSha}\``,
      "",
      "| Property | Value |",
      "|---|---|",
      `| Image | [${i.image}](${pkg}) |`,
      `| Digest | \`${i.digest}\` |`,
      "",
      "**Tags**",
      "```",
      i.tags.trim(),
      "```",
      "**Labels**",
      "```",
      (i.labels || "").trim(),
      "```",
    ].join("\n");
  }
  const imageTag = i.tags.trim().split("\n")[0].trim();
  return [
    marker,
    `## Docker image metadata — \`${imageTag}\``,
    "",
    "| Property | Value |",
    "|---|---|",
    `| Ref | \`${i.ref}\` |`,
    `| Image | [${i.image}](${pkg}) |`,
    `| Digest | \`${i.digest}\` |`,
    "",
    "**Tags**",
    "```",
    i.tags.trim(),
    "```",
  ].join("\n");
}

const clip = (s: string, max: number) => (s.length > max ? s.slice(0, max - 1) + "…" : s);

/** The card's `## 🐳 Build` section: image, tags, digest, run (escaped; fences that values cannot close). */
export function cardBuildSection(i: MetaInput): string {
  const tags = i.tags.trim().split("\n").map((t) => t.trim()).filter(Boolean);
  const head = i.kind === "pr" ? `${i.image}:${i.shortSha || ""}` : tags[0] || i.image;
  const pkg = strictPackageUrl(i.image);
  const digestOk = /^sha256:[0-9a-f]{64}$/.test(i.digest);
  const run = /^https:\/\/[^\s<>()|[\]]+$/.test(i.runUrl || "") ? i.runUrl : "";
  const md = [
    `## 🐳 Build — ${i.kind === "pr" ? "PR build" : "ref build"} · ${code(head, 300)}`,
    "",
    "| Property | Value |",
    "|---|---|",
    ...(i.kind === "ref" && i.ref ? [`| Ref | ${code(i.ref, 120)} |`] : []),
    `| Image | ${pkg ? `[${esc(i.image)}](${pkg})` : esc(i.image)} |`,
    `| Digest | ${digestOk ? `\`${i.digest}\`` : esc(i.digest || "—")} |`,
    ...(run ? [`| Run | [workflow run](${run}) |`] : []),
    "",
    "**Tags**",
    "",
    fenced("", clip(tags.join("\n"), 4000)),
  ];
  const labels = (i.labels || "").trim();
  if (labels) md.push("", "<details>", "  <summary>Labels</summary>", "", fenced("", clip(labels, 4000)), "", "</details>");
  return md.join("\n") + "\n";
}

export function inputFromEnv(e: Record<string, string | undefined>): MetaInput {
  return {
    kind: e.KIND === "ref" ? "ref" : "pr",
    image: e.IMAGE || "", digest: e.DIGEST || "", tags: e.TAGS || "", labels: e.LABELS || "",
    shortSha: e.SHORT_SHA || "", ref: e.REF_NAME || "", suffix: e.IMAGE_SUFFIX || "", runUrl: e.RUN_URL || "",
  };
}

export default async function run({ core, github, context }: Ctx): Promise<void> {
  const { owner, repo } = context.repo as { owner: string; repo: string };
  const issue_number = Number(process.env.PR_NUMBER);
  if (!Number.isInteger(issue_number) || issue_number <= 0) return core.info("no PR number — no build metadata comment");
  const i = inputFromEnv(process.env);
  const { layout, warning } = parseLayout(process.env.PR_COMMENT_LAYOUT);
  if (warning) core.warning(warning);
  if (layout === "card") {
    const r = await writeCardSections({ github, owner, repo, issue: issue_number, suffix: i.suffix, sections: [["build", cardBuildSection(i)]], info: core.info });
    return core.info(`🐳 build section written to card comment #${r.id} (${r.attempts} attempt(s))`);
  }
  const marker = timelineMarker(i.suffix);
  const body = timelineBody(i);
  const comments = (await github.paginate(github.rest.issues.listComments, { owner, repo, issue_number, per_page: 100 })) as Array<{ id: number; body?: string; user?: { type?: string } }>;
  const previous = comments.find((c) => c.user?.type === "Bot" && c.body?.includes(marker));
  if (previous) await github.rest.issues.updateComment({ owner, repo, comment_id: previous.id, body });
  else await github.rest.issues.createComment({ owner, repo, issue_number, body });
}
