// 📝 GitHub Release of a `v*` tag build — docker-multiarch-cicd.yaml's `github-release` job (findOrCreate) and the
// `slsa-report` job's "Add SLSA report and publish GitHub release" step (publish). Was inline JavaScript.
//
// A monorepo with ONE caller workflow per image (planeodev/docker-voting-app-example: vote / result / worker / seed)
// runs N workflows on the same tag, concurrently:
//
// R1 `getReleaseByTag` does not return DRAFT releases, so each workflow created its own draft. Now: list every
//    release (drafts included — the job's token has contents: write) and reuse one whose tag_name matches (published
//    first, else the lowest-id draft); only when none exists create a draft, then list again and, if several drafts
//    exist for the tag, keep the lowest id and delete ONLY the draft this run created. Never a published release, never
//    another run's draft. Residual: two runs that both list before either draft is visible keep two drafts.
// R2 one fixed marker pair `<!-- slsa-report:start/end -->` meant every image's run replaced the previous image's
//    section. Now one pair per image: `<!-- slsa-report:<suffix>:start -->` / `…:end -->` (empty suffix = today's
//    pair, so a single-image repository's notes are byte-for-byte unchanged). Each run upserts only its own section;
//    the others are kept, in stable order (sorted by suffix, the unsuffixed one first). The body is re-read right
//    before updateRelease and the merge is redone when it changed; after the update the section is checked again.
//    Residual (no ETag on releases): a writer that reads between our check and our update can still drop our section
//    once; the post-update check then rewrites it.
//
// Pure halves: pickRelease, dedupeDrafts, slsaMarkers, slsaSection, upsertSlsaSection (release.test.ts).
import type { Ctx } from "../image-security/types.ts";

export interface Rel { id: number; tag_name?: string; draft?: boolean; prerelease?: boolean; html_url?: string; body?: string | null }

/** The release to reuse for a tag: a published one (lowest id) else the lowest-id draft; undefined when none. */
export function pickRelease(list: Rel[] | undefined, tag: string): Rel | undefined {
  const hits = (list || []).filter((r) => r && r.tag_name === tag).sort((a, b) => a.id - b.id);
  return hits.find((r) => !r.draft) || hits[0];
}

/**
 * After this run created draft `createdId`: which release to use and which of THIS run's drafts to delete.
 * A published release for the tag wins (our draft is deleted); else the lowest-id draft wins (ours is deleted when it
 * is not the lowest). Other runs' releases are never in `remove`.
 */
export function dedupeDrafts(list: Rel[] | undefined, tag: string, createdId: number): { keep?: Rel; remove: number[] } {
  const hits = (list || []).filter((r) => r && r.tag_name === tag).sort((a, b) => a.id - b.id);
  const published = hits.find((r) => !r.draft);
  const keep = published || hits.find((r) => r.draft);
  if (!keep) return { remove: [] };
  const mine = hits.find((r) => r.id === createdId);
  return { keep, remove: mine && mine.draft && keep.id !== createdId ? [createdId] : [] };
}

export const PRERELEASE = /(?:^|[-.])(alpha|beta|rc|pre)(?:[-./\d]|$)/i;

/** Per-image marker suffix: the docker-meta marker's normalisation (no `-->`, no line breaks), lowercase, trimmed, no
 *  slashes at the ends, anything outside [a-z0-9._/-] → `-` (vote, result, svc/api stay as they are). */
export function sectionKey(suffix: string | undefined): string {
  return String(suffix || "").toLowerCase().replace(/-->/g, "").replace(/[\r\n]/g, "").trim().replace(/^\/+|\/+$/g, "").replace(/[^a-z0-9._/-]/g, "-");
}

export function slsaMarkers(suffix: string | undefined): { start: string; end: string; key: string } {
  const k = sectionKey(suffix);
  return k ? { key: k, start: `<!-- slsa-report:${k}:start -->`, end: `<!-- slsa-report:${k}:end -->` } : { key: "", start: "<!-- slsa-report:start -->", end: "<!-- slsa-report:end -->" };
}

export interface SectionIn { tag: string; image: string; digest: string; subject: string; report: string; serverUrl: string; owner: string; repo: string; runId: string | number; suffix?: string }

/** The section — for an empty suffix EXACTLY the old inline template (same package link). */
export function slsaSection(i: SectionIn): string {
  const { start, end, key } = slsaMarkers(i.suffix);
  const repositoryUrl = `${i.serverUrl}/${i.owner}/${i.repo}`;
  const tagUrl = `${repositoryUrl}/releases/tag/${encodeURIComponent(i.tag)}`;
  const packageUrl = `${repositoryUrl}/pkgs/container/${encodeURIComponent(key ? `${i.repo}/${key}` : i.repo)}`;
  const workflowRunUrl = `${repositoryUrl}/actions/runs/${i.runId}`;
  return `${start}
## 🛡️ SLSA verification${key ? ` — \`${key.replace(/`/g, "")}\`` : ""}

| Property | Value |
|---|---|
| Status | ✅ Verified |
| Tag | [\`${i.tag}\`](${tagUrl}) |
| Container package | [\`${i.image}\`](${packageUrl}) |
| Digest | \`${i.digest}\` |
| Subject | \`${i.subject}\` |
| Workflow run | [View verification run](${workflowRunUrl}) |

${i.report || ""}

${end}`;
}

const reEsc = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const ANY = /<!-- slsa-report:(?:([a-z0-9._/-]+):)?start -->[\s\S]*?<!-- slsa-report:(?:\1:)?end -->/g;

/** The keys ("" = unsuffixed) of the slsa-report sections in a body, in order. */
export function sectionKeys(body: string): string[] {
  const out: string[] = [];
  for (const m of (body || "").matchAll(ANY)) {
    const k = m[1] || "";
    // the unsuffixed pair must not swallow a suffixed end marker (and vice versa): accept only a matching pair
    if (m[0].endsWith(slsaMarkers(k).end)) out.push(k);
  }
  return out;
}

/**
 * Replace this image's section in place, or insert it so the sections stay sorted by key ("" first). A body without
 * any section gets it appended exactly as before (`${body.trimEnd()}\n\n${section}`.trim()).
 */
export function upsertSlsaSection(body: string | null | undefined, suffix: string | undefined, section: string): string {
  const current = body || "";
  const { start, end, key } = slsaMarkers(suffix);
  const own = new RegExp(`${reEsc(start)}[\\s\\S]*?${reEsc(end)}`, "m");
  if (own.test(current)) return current.replace(own, () => section); // a function: `$&` in the report stays literal
  const keys = sectionKeys(current);
  if (!keys.length) return `${current.trimEnd()}\n\n${section}`.trim();
  const after = keys.filter((k) => k > key).sort()[0];
  if (after !== undefined) {
    const m = slsaMarkers(after);
    const at = current.indexOf(m.start);
    return `${current.slice(0, at)}${section}\n\n${current.slice(at)}`;
  }
  const last = slsaMarkers(keys.filter((k) => k < key).sort().pop() ?? keys[keys.length - 1]);
  const endAt = current.indexOf(last.end, current.indexOf(last.start)) + last.end.length;
  return `${current.slice(0, endAt)}\n\n${section}${current.slice(endAt)}`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `github-release` job: find (drafts included) or create the tag's draft release. Env: TAG_NAME. */
export async function findOrCreate({ core, github, context }: Ctx): Promise<void> {
  const { owner, repo } = context.repo as { owner: string; repo: string };
  const tag = process.env.TAG_NAME || "";
  if (!tag) return core.setFailed("The release-build job did not provide an effective_ref tag.");
  const list = async () => (await github.paginate(github.rest.repos.listReleases, { owner, repo, per_page: 100 })) as Rel[];
  let release = pickRelease(await list(), tag);
  let created = false;
  if (release) {
    core.info(`Found existing GitHub Release for tag ${tag} (${release.draft ? "draft" : "published"}): ${release.html_url}`);
  } else {
    core.info(`No GitHub Release exists for tag ${tag}; creating a draft release.`);
    const { data } = await github.rest.repos.createRelease({ owner, repo, tag_name: tag, name: tag, draft: true, prerelease: PRERELEASE.test(tag), generate_release_notes: true });
    release = data as Rel;
    created = true;
    // a concurrent workflow on the same tag may have created its own draft meanwhile
    const pause = Number(process.env.RELEASE_DEDUPE_PAUSE_MS ?? 2000);
    if (pause > 0) await sleep(pause);
    const d = dedupeDrafts(await list(), tag, release.id);
    for (const id of d.remove) {
      await github.rest.repos.deleteRelease({ owner, repo, release_id: id });
      core.info(`Deleted this run's duplicate draft ${id} for ${tag}; using release ${d.keep!.id}.`);
      created = false;
    }
    if (d.keep) release = d.keep;
    if (created) core.notice(`Created draft GitHub Release for ${tag}: ${release.html_url}`);
  }
  core.setOutput("release_id", String(release.id));
  core.setOutput("release_url", release.html_url || "");
  core.setOutput("release_created", String(created));
  core.setOutput("release_draft", String(release.draft));
  core.setOutput("release_prerelease", String(release.prerelease));
  core.setOutput("tag_name", release.tag_name || "");
}

/**
 * `slsa-report` job: upsert this image's verified section into the release notes and publish (`draft: false`, as
 * before). Env: RELEASE_ID, RELEASE_URL, TAG_NAME, IMAGE, DIGEST, SUBJECT, SLSA_REPORT, IMAGE_SUFFIX.
 */
export async function publish({ core, github, context }: Ctx): Promise<void> {
  const { owner, repo } = context.repo as { owner: string; repo: string };
  const e = process.env;
  const releaseId = Number(e.RELEASE_ID);
  const tag = e.TAG_NAME || "";
  if (!Number.isInteger(releaseId) || releaseId <= 0) return core.setFailed(`Invalid GitHub Release ID: ${e.RELEASE_ID}`);
  const section = slsaSection({
    tag, image: e.IMAGE || "", digest: e.DIGEST || "", subject: e.SUBJECT || "", report: e.SLSA_REPORT || "",
    serverUrl: String(context.serverUrl || "https://github.com"), owner, repo, runId: context.runId, suffix: e.IMAGE_SUFFIX || "",
  });
  const attempts = Math.max(1, Number(e.RELEASE_UPDATE_ATTEMPTS || 5) || 5);
  const pause = Number(e.RELEASE_RETRY_PAUSE_MS ?? 1500);
  const get = async () => (await github.rest.repos.getRelease({ owner, repo, release_id: releaseId })).data as Rel;
  for (let a = 1; a <= attempts; a++) {
    if (a > 1 && pause > 0) await sleep(pause * (0.5 + Math.random()));
    const release = await get();
    if (release.tag_name !== tag) return core.setFailed(`Prepared release tag ${release.tag_name} does not match the verified tag ${tag}.`);
    const body = upsertSlsaSection(release.body, e.IMAGE_SUFFIX, section);
    const fresh = await get(); // re-read right before the update
    if ((fresh.body || "") !== (release.body || "")) { core.info(`release ${releaseId} body changed while preparing — retry ${a}/${attempts}`); continue; }
    await github.rest.repos.updateRelease({ owner, repo, release_id: releaseId, body, draft: false });
    const after = await get();
    if ((after.body || "").includes(section)) {
      core.notice(`Published verified release ${tag}: ${e.RELEASE_URL || `${context.serverUrl}/${owner}/${repo}/releases/tag/${encodeURIComponent(tag)}`}`);
      return;
    }
    core.info(`release ${releaseId}: a concurrent update dropped this image's section — retry ${a}/${attempts}`);
  }
  core.warning(`release ${releaseId}: this image's SLSA section could not be confirmed after ${attempts} attempts`);
}
