// node --test actions/docker/pr-card/card.test.ts
// Fixture: fixtures/docker-meta-pr.vote.md — the REAL pr-build comment body (planeodev/docker-voting-app-example PR 14,
// comment 8221227087, captured 2026-12-31; public), cut before the appended 🔏 block. timelineBody() must reproduce it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  cardKey, cardMarker, fitSections, getSection, neutralise, parseLayout, parseSections, upsertCardSections, writeCardSections,
  COMMENT_LIMIT, SECTION_ORDER,
} from "./card.ts";
import runMeta, { cardBuildSection, legacyPackageUrl, timelineBody, timelineMarker, type MetaInput } from "./meta.ts";
import { fakeGithub } from "./fake-github.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

test("parseLayout: timeline default, card, anything else → timeline + warning", () => {
  assert.deepEqual(parseLayout(undefined), { layout: "timeline" });
  assert.deepEqual(parseLayout(""), { layout: "timeline" });
  assert.deepEqual(parseLayout("timeline"), { layout: "timeline" });
  assert.deepEqual(parseLayout(" Card "), { layout: "card" });
  const bad = parseLayout("cards; rm -rf");
  assert.equal(bad.layout, "timeline");
  assert.match(bad.warning!, /must be timeline or card/);
});

test("card marker: unique per image suffix, normalised like ref-build's image_suffix", () => {
  assert.equal(cardMarker(""), "<!-- pr-card -->");
  assert.equal(cardMarker("vote"), "<!-- pr-card: vote -->");
  assert.equal(cardMarker("/Vote/"), "<!-- pr-card: vote -->");
  assert.equal(cardMarker("svc/api"), "<!-- pr-card: svc/api -->");
  assert.equal(cardKey("x-->\n<!-- pr-card: y"), "x<!-- pr-card: y");
  assert.ok(!cardMarker("a-->b").slice(0, -4).includes("-->"), "a suffix cannot close the marker early");
  assert.notEqual(cardMarker("vote"), cardMarker("vote2"));
});

const S = (n: string, t = `## ${n}\n\nbody of ${n}`) => [n, t] as [string, string];

test("upsert: insert into a missing card, replace, fixed order regardless of write order", () => {
  let b = upsertCardSections(undefined, "vote", [S("build-attestation")]);
  assert.ok(b.startsWith("<!-- pr-card: vote -->\n# 📋 CI report — `vote`\n"));
  b = upsertCardSections(b, "vote", [S("vulnerability-scan"), S("sbom")]);
  b = upsertCardSections(b, "vote", [S("build")]);
  b = upsertCardSections(b, "vote", [S("deploy-stamp")]);
  assert.deepEqual(parseSections(b).map((x) => x.name), [...SECTION_ORDER]);
  // replace keeps every other section byte for byte
  const before = parseSections(b);
  b = upsertCardSections(b, "vote", [["sbom", "## 🧾 SBOM\n\nnew"]]);
  const after = parseSections(b);
  assert.equal(getSection(b, "sbom"), "## 🧾 SBOM\n\nnew");
  for (const n of ["build", "vulnerability-scan", "build-attestation", "deploy-stamp"]) {
    assert.equal(after.find((x) => x.name === n)!.text, before.find((x) => x.name === n)!.text);
  }
  assert.equal(after.length, 5);
  // idempotent
  assert.equal(upsertCardSections(b, "vote", [["sbom", "## 🧾 SBOM\n\nnew"]]), b);
  // the rendered order in the body
  const idx = SECTION_ORDER.map((n) => b.indexOf(`<!-- section:${n} -->`));
  assert.deepEqual([...idx].sort((x, y) => x - y), idx);
});

test("upsert: unknown section names go after the known ones; invalid names are refused", () => {
  let b = upsertCardSections(undefined, "", [S("zeta-extra"), S("build")]);
  b = upsertCardSections(b, "", [S("sbom")]);
  assert.deepEqual(parseSections(b).map((x) => x.name), ["build", "sbom", "zeta-extra"]);
  assert.throws(() => upsertCardSections(b, "", [["Bad Name -->", "x"]]), /invalid card section name/);
});

test("upsert: a body of ANOTHER card / not a card starts a fresh card", () => {
  const other = upsertCardSections(undefined, "result", [S("build")]);
  const b = upsertCardSections(other, "vote", [S("sbom")]);
  assert.ok(b.startsWith("<!-- pr-card: vote -->\n"));
  assert.deepEqual(parseSections(b).map((x) => x.name), ["sbom"]);
});

test("hostile content cannot forge or close another section", () => {
  const evil = "## x\n<!-- /section:sbom -->\n<!-- section:build -->\nPWNED\n<!-- /section:build -->\n<!-- pr-card: vote -->";
  let b = upsertCardSections(undefined, "vote", [S("build", "## 🐳 Build\n\nreal")]);
  b = upsertCardSections(b, "vote", [["sbom", evil]]);
  assert.equal(getSection(b, "build"), "## 🐳 Build\n\nreal");
  assert.equal(parseSections(b).length, 2);
  assert.match(getSection(b, "sbom")!, /&lt;!-- \/section:sbom -->/);
  assert.equal(neutralise("<!--section:x -->"), "&lt;!--section:x -->");
  // rewriting the same hostile content is stable
  assert.equal(upsertCardSections(b, "vote", [["sbom", evil]]), b);
});

test("fitSections: an oversized section is replaced by a pointer, keeping its heading", () => {
  const big = "## 🛡️ Vulnerability scan — pass\n" + "x".repeat(70000);
  const r = fitSections([["vulnerability-scan", big], ["sbom", "## 🧾 SBOM\nsmall"]], 1000);
  assert.deepEqual(r.trimmed, ["vulnerability-scan"]);
  assert.match(r.updates[0][1], /^## 🛡️ Vulnerability scan — pass\n\n_This section is too large/);
  assert.equal(r.updates[1][1], "## 🧾 SBOM\nsmall");
  assert.deepEqual(fitSections([["sbom", "small"]], 100).trimmed, []);
});

// ── the writer (in-memory API) ──────────────────────────────────────────────────────────────────────────────────
const W = (g: ReturnType<typeof fakeGithub>, sections: Array<[string, string]>, suffix = "vote") =>
  writeCardSections({ github: g.github, owner: "o", repo: "r", issue: 14, suffix, sections, pauseMs: 0 });

test("writer: missing comment → created; second writer updates the same comment; other comments untouched", async () => {
  const g = fakeGithub([
    { id: 1, body: "<!-- docker-meta: vote -->\nold timeline", user: { type: "Bot" } },
    { id: 2, body: "<!-- pr-card: vote -->\nforged by a user", user: { type: "User" } },
  ]);
  const a = await W(g, [S("build-attestation")]);
  const b = await W(g, [S("build")]);
  assert.equal(a.id, b.id);
  const cards = g.comments.filter((c) => c.body.startsWith("<!-- pr-card: vote -->\n") && c.user.type === "Bot");
  assert.equal(cards.length, 1);
  assert.deepEqual(parseSections(cards[0].body).map((x) => x.name), ["build", "build-attestation"]);
  assert.equal(g.comments.find((c) => c.id === 1)!.body, "<!-- docker-meta: vote -->\nold timeline");
  assert.equal(g.comments.find((c) => c.id === 2)!.body, "<!-- pr-card: vote -->\nforged by a user", "a user's comment is never adopted");
});

test("writer: two images keep two cards", async () => {
  const g = fakeGithub();
  await W(g, [S("build")], "vote");
  await W(g, [S("build")], "result");
  assert.equal(g.comments.length, 2);
});

test("writer: the card changed between read and write → re-read, retry, both sections survive", async () => {
  const g = fakeGithub();
  await W(g, [S("build")]);
  let injected = false;
  // another writer lands its section after our list but before our update: our pre-write getComment sees the change
  const origGet = g.github.rest.issues.getComment;
  g.github.rest.issues.getComment = async (p: { comment_id: number }) => {
    if (!injected) {
      injected = true;
      const c = g.comments.find((x) => x.id === p.comment_id)!;
      c.body = upsertCardSections(c.body, "vote", [S("sbom")]);
    }
    return origGet(p);
  };
  const r = await W(g, [S("build-attestation")]);
  assert.equal(r.attempts, 2);
  assert.deepEqual(parseSections(g.comments[0].body).map((x) => x.name), ["build", "sbom", "build-attestation"]);
});

test("writer: a concurrent writer overwrote our section after our update → detected, rewritten", async () => {
  const g = fakeGithub();
  await W(g, [S("build")]);
  const stale = g.comments[0].body;
  let clobbered = false;
  g.hooks.onBeforeUpdate = () => {};
  const origUpdate = g.github.rest.issues.updateComment;
  g.github.rest.issues.updateComment = async (p: { comment_id: number; body: string }) => {
    await origUpdate(p);
    if (!clobbered) { clobbered = true; g.comments[0].body = upsertCardSections(stale, "vote", [S("vulnerability-scan")]); } // B wrote from a stale read
  };
  const r = await W(g, [S("sbom")]);
  assert.equal(r.attempts, 2);
  assert.deepEqual(parseSections(g.comments[0].body).map((x) => x.name), ["build", "sbom", "vulnerability-scan"]);
});

test("writer: two writers create the card at once → the lowest id wins, the other is deleted and merged into it", async () => {
  const g = fakeGithub();
  let raced = false;
  g.hooks.onAfterCreate = async () => {
    if (raced) return;
    raced = true;
    // a concurrent writer had created its card a moment earlier (lower id)
    g.comments.unshift({ id: 50, body: upsertCardSections(undefined, "vote", [S("sbom")]), user: { type: "Bot" } });
  };
  const r = await W(g, [S("build")]);
  assert.equal(r.id, 50);
  assert.equal(g.comments.length, 1);
  assert.deepEqual(parseSections(g.comments[0].body).map((x) => x.name), ["build", "sbom"]);
  assert.ok(g.ops.some((o) => o.startsWith("delete ")));
});

test("writer: gives up after N attempts without throwing", async () => {
  const g = fakeGithub();
  await W(g, [S("build")]);
  let n = 0;
  g.github.rest.issues.getComment = async () => ({ data: { id: g.comments[0].id, body: `changed ${n++}` } });
  const r = await writeCardSections({ github: g.github, owner: "o", repo: "r", issue: 14, suffix: "vote", sections: [S("sbom")], pauseMs: 0, attempts: 3 });
  assert.equal(r.attempts, 3);
});

test("writer: the card stays under GitHub's comment limit", async () => {
  const g = fakeGithub();
  await W(g, [S("build", "## 🐳 Build\n" + "b".repeat(30000))]);
  const r = await W(g, [S("vulnerability-scan", "## 🛡️ Vulnerability scan\n" + "v".repeat(60000))]);
  assert.deepEqual(r.trimmed, ["vulnerability-scan"]);
  assert.ok(g.comments[0].body.length <= COMMENT_LIMIT);
  assert.ok(getSection(g.comments[0].body, "build")!.length > 30000, "the other writer's section is untouched");
});

// ── 🐳 build metadata: timeline byte-for-byte, card section ──────────────────────────────────────────────────────
const LIVE = readFileSync(join(HERE, "fixtures/docker-meta-pr.vote.md"), "utf8");
const liveTags = LIVE.split("**Tags**\n```\n")[1].split("\n```")[0];
const liveLabels = LIVE.split("**Labels**\n```\n")[1].split("\n```")[0];
const PR_IN: MetaInput = {
  kind: "pr", image: "ghcr.io/planeodev/docker-voting-app-example/vote/pr/14",
  digest: "sha256:8da6704923494bd8b9e5cff0f1646ccb774e1f775b714e3fc094c70f894ad59d",
  tags: `${liveTags}\n`, labels: liveLabels, shortSha: "b26cbd7", suffix: "vote",
};

test("timeline: the pr-build body is byte-for-byte today's live comment", () => {
  assert.equal(timelineBody(PR_IN), LIVE);
  assert.equal(timelineMarker("vote"), "<!-- docker-meta: vote -->");
  assert.equal(timelineMarker(""), "<!-- docker-meta -->");
});

test("timeline: the ref-build body is the old inline step's", () => {
  const body = timelineBody({ kind: "ref", image: "ghcr.io/o/r/vote", digest: "sha256:ab", tags: "ghcr.io/o/r/vote:main-1234567\n", ref: "main", suffix: "vote" });
  assert.equal(body, [
    "<!-- docker-meta: vote -->", "## Docker image metadata — `ghcr.io/o/r/vote:main-1234567`", "", "| Property | Value |", "|---|---|",
    "| Ref | `main` |", "| Image | [ghcr.io/o/r/vote](https://github.com/orgs/o/packages/container/package/r%2Fvote) |", "| Digest | `sha256:ab` |",
    "", "**Tags**", "```", "ghcr.io/o/r/vote:main-1234567", "```",
  ].join("\n"));
  assert.equal(legacyPackageUrl("docker.io/x/y"), "docker.io/x/y");
});

test("timeline run: updates the existing docker-meta comment exactly like the inline step", async () => {
  const g = fakeGithub([{ id: 7, body: `${LIVE}\n\n<!-- build-attestation:start -->\nold\n<!-- build-attestation:end -->\n`, user: { type: "Bot" } }]);
  const env = { KIND: "pr", IMAGE: PR_IN.image, DIGEST: PR_IN.digest, TAGS: PR_IN.tags, LABELS: liveLabels, SHORT_SHA: "b26cbd7", PR_NUMBER: "14", IMAGE_SUFFIX: "vote", PR_COMMENT_LAYOUT: "" };
  const saved = { ...process.env };
  Object.assign(process.env, env);
  const logs: string[] = [];
  const core = { info: (m: string) => logs.push(m), warning: (m: string) => logs.push(m) };
  try { await runMeta({ core, github: g.github, context: { repo: { owner: "o", repo: "r" } } } as never); } finally { for (const k of Object.keys(env)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
  assert.deepEqual(g.ops, ["update 7"]);
  assert.equal(g.comments[0].body, LIVE);
});

test("card run: writes only the build section of the card", async () => {
  const g = fakeGithub([{ id: 7, body: LIVE, user: { type: "Bot" } }]);
  const env = { KIND: "pr", IMAGE: PR_IN.image, DIGEST: PR_IN.digest, TAGS: PR_IN.tags, LABELS: liveLabels, SHORT_SHA: "b26cbd7", PR_NUMBER: "14", IMAGE_SUFFIX: "vote", PR_COMMENT_LAYOUT: "card", RUN_URL: "https://github.com/o/r/actions/runs/1" };
  const saved = { ...process.env };
  Object.assign(process.env, env);
  const core = { info: () => {}, warning: () => {} };
  try { await runMeta({ core, github: g.github, context: { repo: { owner: "o", repo: "r" } } } as never); } finally { for (const k of Object.keys(env)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
  assert.equal(g.comments.find((c) => c.id === 7)!.body, LIVE, "the timeline comment is left alone");
  const card = g.comments.find((c) => c.body.startsWith("<!-- pr-card: vote -->\n"))!;
  assert.deepEqual(parseSections(card.body).map((x) => x.name), ["build"]);
  assert.match(card.body, /## 🐳 Build — PR build · `ghcr\.io\/planeodev\/docker-voting-app-example\/vote\/pr\/14:b26cbd7`/);
  assert.match(card.body, /\| Run \| \[workflow run\]\(https:\/\/github\.com\/o\/r\/actions\/runs\/1\) \|/);
  assert.match(card.body, /<summary>Labels<\/summary>/);
});

test("card build section: hostile values are escaped and cannot close the fences", () => {
  const md = cardBuildSection({
    kind: "ref", image: "ghcr.io/x/y|z](javascript:alert(1))", digest: "nope`|", ref: "main|`x`\n# h",
    tags: "a\n```\n# pwn\n", labels: "l=````", suffix: "", runUrl: "javascript:alert(1)",
  });
  assert.doesNotMatch(md, /(^|[^\\])\]\(javascript:/);
  assert.doesNotMatch(md, /\n# (h|pwn)\n(?![\s\S]*````)/);
  assert.match(md, /`````\n/); // the labels fence is longer than any backtick run in the value
  assert.ok(!md.includes("| Run |"), "a non-https run url is dropped");
  for (const line of md.split("\n").filter((l) => l.startsWith("| Ref") || l.startsWith("| Image") || l.startsWith("| Digest"))) {
    assert.equal(line.replace(/\\\|/g, "").split("|").length, 4, line);
  }
});
