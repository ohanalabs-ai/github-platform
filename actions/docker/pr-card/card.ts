// 📋 PR comment layout — `pr-comment-layout: timeline | card` (docker-multiarch-cicd.yaml, docker-image-security.yaml,
// docker-scan-attest.yaml).
//
//   timeline (default) — today's separate comments, unchanged markers: `<!-- docker-meta[: <suffix>] -->` (🐳 build
//                        metadata + the 🔏 section), `<!-- image-security:<repo> -->` (the Trivy report).
//   card               — ONE sticky comment per image, marker `<!-- pr-card[: <suffix>] -->`, holding every section in a
//                        fixed order (SECTION_ORDER). Each writer upserts ONLY its own `<!-- section:<name> -->…
//                        <!-- /section:<name> -->` block, so jobs finishing in any order never clobber each other.
//
// Concurrency: issue comments have no ETag / If-Match. writeCardSections() re-reads the comment right before the
// update and starts over when it changed, then re-reads after the update and rewrites when its section is gone.
// Two writers creating the card at the same moment: the comment with the LOWEST id wins; a writer whose own new
// comment is not the lowest deletes it and retries into the winner. Residual race (documented, not closable without
// an ETag): writer B can read between writer A's pre-write check and A's update and then overwrite A's section after
// A's post-write check; A's section is then missing until A's job — or the next run — writes it again.
//
// Everything here is pure except writeCardSections() (github-script's `github`). Unit tests: card.test.ts.

export type Layout = "timeline" | "card";
/** Fixed order of the card's sections; unknown names (future writers) follow, in insertion order. */
export const SECTION_ORDER = ["build", "sbom", "vulnerability-scan", "build-attestation", "deploy-stamp"] as const;
/** GitHub rejects a comment body above 65 536 characters. */
export const COMMENT_LIMIT = 65536;

/** `timeline` | `card`; empty → timeline. Anything else → timeline plus a warning for the caller to print. */
export function parseLayout(raw: string | undefined): { layout: Layout; warning?: string } {
  const v = (raw || "").trim().toLowerCase();
  if (!v || v === "timeline") return { layout: "timeline" };
  if (v === "card") return { layout: "card" };
  return { layout: "timeline", warning: `pr-comment-layout must be timeline or card (got '${v.slice(0, 20)}') — using timeline` };
}

/**
 * The image key of the card: the `image-name-suffix` normalised like ref-build's image_suffix (lowercase, no leading /
 * trailing slashes) and like the docker-meta marker (no `-->`, no line breaks). "" for a single-image repository.
 */
export function cardKey(suffix: string | undefined): string {
  return String(suffix || "").toLowerCase().replace(/-->/g, "").replace(/[\r\n]/g, "").trim().replace(/^\/+|\/+$/g, "");
}

export function cardMarker(suffix: string | undefined): string {
  const k = cardKey(suffix);
  return `<!-- pr-card${k ? ": " + k : ""} -->`;
}

const NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;
const open = (n: string) => `<!-- section:${n} -->`;
const close = (n: string) => `<!-- /section:${n} -->`;

/** Section content can come from untrusted values: neutralise anything that would look like one of our markers. */
export function neutralise(content: string): string {
  return String(content || "").replace(/<!--(\s*)(\/?section:|pr-card)/g, "&lt;!--$1$2");
}

/** The title line of a card (after the marker). */
export function cardTitle(suffix: string | undefined): string {
  const k = cardKey(suffix);
  return `# 📋 CI report${k ? ` — \`${k.replace(/`/g, "")}\`` : ""}`;
}

interface Block { name: string; text: string }

/** The section blocks of a card body, in document order (malformed / unclosed blocks are ignored). */
export function parseSections(body: string): Block[] {
  const out: Block[] = [];
  const re = /<!-- section:([a-z0-9][a-z0-9-]{0,40}) -->\n?([\s\S]*?)\n?<!-- \/section:\1 -->/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body || ""))) if (!out.some((b) => b.name === m![1])) out.push({ name: m[1], text: m[2] });
  return out;
}

/** The content of one section, or undefined. */
export function getSection(body: string | undefined, name: string): string | undefined {
  return parseSections(body || "").find((b) => b.name === name)?.text;
}

function rank(name: string): number {
  const i = (SECTION_ORDER as readonly string[]).indexOf(name);
  return i < 0 ? SECTION_ORDER.length : i;
}

/**
 * Insert or replace sections of a card body. Every other section is kept byte for byte; sections are rendered in
 * SECTION_ORDER (unknown names after, in their existing order). A missing / foreign body starts a new card.
 */
export function upsertCardSections(body: string | undefined, suffix: string | undefined, updates: Array<[string, string]>): string {
  const marker = cardMarker(suffix);
  const b = body || "";
  const blocks = b.startsWith(marker) ? parseSections(b) : [];
  for (const [name, content] of updates) {
    if (!NAME.test(name)) throw new Error(`invalid card section name '${String(name).slice(0, 40)}'`);
    const text = neutralise(content).replace(/\s+$/, "");
    const at = blocks.findIndex((x) => x.name === name);
    if (at >= 0) blocks[at] = { name, text };
    else blocks.push({ name, text });
  }
  const ordered = blocks.map((x, i) => ({ x, i })).sort((p, q) => rank(p.x.name) - rank(q.x.name) || p.i - q.i).map((p) => p.x);
  const parts = [marker, cardTitle(suffix), ""];
  for (const s of ordered) parts.push(open(s.name), s.text, close(s.name), "");
  return parts.join("\n").replace(/\n+$/, "") + "\n";
}

/** Keep a body under the comment limit: an oversized section is replaced by a pointer to the run summary. */
export function fitSections(updates: Array<[string, string]>, others: number, limit = COMMENT_LIMIT): { updates: Array<[string, string]>; trimmed: string[] } {
  const trimmed: string[] = [];
  const total = () => others + updates.reduce((n, [k, v]) => n + v.length + 2 * k.length + 40, 0);
  const out = updates.map(([k, v]) => [k, v] as [string, string]);
  while (total() > limit - 200) {
    const big = out.reduce((a, c, i) => (c[1].length > out[a][1].length ? i : a), 0);
    if (out[big][1].length < 300) break;
    trimmed.push(out[big][0]);
    const head = out[big][1].split("\n", 1)[0];
    out[big] = [out[big][0], `${head.startsWith("## ") ? head : `## ${out[big][0]}`}\n\n_This section is too large for the card comment (GitHub's ${limit}-character limit) — see the workflow run summary._\n`];
  }
  return { updates: out, trimmed };
}

// ── the github-script half ───────────────────────────────────────────────────────────────────────────────────────
interface Comment { id: number; body?: string; user?: { type?: string } }
export interface WriteOpts {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  github: any;
  owner: string; repo: string; issue: number;
  suffix: string;
  sections: Array<[string, string]>;
  info?: (m: string) => void;
  attempts?: number;
  /** pause before a retry / the post-write check (ms); tests pass 0 */
  pauseMs?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function cards(o: WriteOpts, marker: string): Promise<Comment[]> {
  const all = (await o.github.paginate(o.github.rest.issues.listComments, { owner: o.owner, repo: o.repo, issue_number: o.issue, per_page: 100 })) as Comment[];
  return all.filter((c) => c.user?.type === "Bot" && (c.body || "").startsWith(marker + "\n")).sort((a, b) => a.id - b.id);
}

const ours = (body: string | undefined, sections: Array<[string, string]>) =>
  sections.every(([n, v]) => getSection(body, n) === neutralise(v).replace(/\s+$/, ""));

/**
 * Upsert `sections` into the image's card comment (create it when missing). Returns the comment id.
 * Re-reads before writing and after writing; retries `attempts` times; throws only when the API throws.
 */
export async function writeCardSections(o: WriteOpts): Promise<{ id: number; attempts: number; trimmed: string[] }> {
  const marker = cardMarker(o.suffix);
  const info = o.info || (() => {});
  const attempts = Math.max(1, o.attempts ?? 5);
  const pause = o.pauseMs ?? 1500;
  let lastId = 0;
  let trimmed: string[] = [];
  for (let a = 1; a <= attempts; a++) {
    if (a > 1 && pause) await sleep(pause * (0.5 + Math.random()));
    const list = await cards(o, marker);
    const mine = list[0];
    // size of everything that is not ours: the card with our sections emptied
    const others = upsertCardSections(mine?.body, o.suffix, o.sections.map(([k]) => [k, ""] as [string, string])).length;
    const fit = fitSections(o.sections, others);
    trimmed = fit.trimmed;
    const body = upsertCardSections(mine?.body, o.suffix, fit.updates);
    if (!mine) {
      const { data } = await o.github.rest.issues.createComment({ owner: o.owner, repo: o.repo, issue_number: o.issue, body });
      lastId = data.id;
      const again = await cards(o, marker);
      if (again.length && again[0].id !== data.id) {
        // another writer created the card first: drop ours, write into theirs
        await o.github.rest.issues.deleteComment({ owner: o.owner, repo: o.repo, comment_id: data.id });
        info(`card ${marker}: a concurrent writer created it first — retrying into #${again[0].id}`);
        continue;
      }
      return { id: data.id, attempts: a, trimmed };
    }
    // re-read right before writing: if the card changed since we read it, start over from the fresh body
    const { data: fresh } = await o.github.rest.issues.getComment({ owner: o.owner, repo: o.repo, comment_id: mine.id });
    if ((fresh.body || "") !== (mine.body || "")) { info(`card #${mine.id} changed while preparing — retry ${a}/${attempts}`); continue; }
    await o.github.rest.issues.updateComment({ owner: o.owner, repo: o.repo, comment_id: mine.id, body });
    lastId = mine.id;
    if (pause) await sleep(pause);
    const { data: after } = await o.github.rest.issues.getComment({ owner: o.owner, repo: o.repo, comment_id: mine.id });
    if (ours(after.body, fit.updates)) return { id: mine.id, attempts: a, trimmed };
    info(`card #${mine.id}: a concurrent writer replaced this section — retry ${a}/${attempts}`);
  }
  info(`card ${marker}: gave up after ${attempts} attempts — the section may be missing until the next run`);
  return { id: lastId, attempts, trimmed };
}
