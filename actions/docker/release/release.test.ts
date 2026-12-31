// node --test actions/docker/release/release.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  dedupeDrafts, findOrCreate, pickRelease, publish, sectionKeys, slsaMarkers, slsaSection, upsertSlsaSection, PRERELEASE, type Rel, type SectionIn,
} from "./release.ts";

// ── R1 ───────────────────────────────────────────────────────────────────────────────────────────────────────────
const R = (id: number, tag: string, draft: boolean): Rel => ({ id, tag_name: tag, draft, html_url: `https://github.com/o/r/releases/${id}` });

test("pickRelease: published first, else the lowest-id draft; other tags ignored; none → undefined", () => {
  assert.equal(pickRelease([R(9, "v1", true), R(3, "v1", true), R(1, "v0", false)], "v1")!.id, 3);
  assert.equal(pickRelease([R(2, "v1", true), R(7, "v1", false)], "v1")!.id, 7);
  assert.equal(pickRelease([R(1, "v0", false)], "v1"), undefined);
  assert.equal(pickRelease(undefined, "v1"), undefined);
  assert.equal(pickRelease([R(1, "v1.0", true)], "v1"), undefined, "exact tag match only");
});

test("dedupeDrafts: keep the lowest draft, delete only THIS run's draft", () => {
  assert.deepEqual(dedupeDrafts([R(5, "v1", true)], "v1", 5), { keep: R(5, "v1", true), remove: [] });
  // we are the higher id → our draft goes
  assert.deepEqual(dedupeDrafts([R(4, "v1", true), R(5, "v1", true)], "v1", 5), { keep: R(4, "v1", true), remove: [5] });
  // we are the lowest → keep ours, never delete the other run's draft
  assert.deepEqual(dedupeDrafts([R(4, "v1", true), R(5, "v1", true), R(6, "v1", true)], "v1", 4), { keep: R(4, "v1", true), remove: [] });
  // a published release for the tag wins; ours is removed; the published one never is
  assert.deepEqual(dedupeDrafts([R(2, "v1", false), R(5, "v1", true)], "v1", 5), { keep: R(2, "v1", false), remove: [5] });
  // our draft got published meanwhile (another run's slsa-report) → never delete it
  assert.deepEqual(dedupeDrafts([R(4, "v1", true), R(5, "v1", false)], "v1", 5).remove, []);
  // our draft not listed yet (eventual consistency) → nothing removed
  assert.deepEqual(dedupeDrafts([R(4, "v1", true)], "v1", 5), { keep: R(4, "v1", true), remove: [] });
  assert.deepEqual(dedupeDrafts([], "v1", 5), { remove: [] });
});

test("prerelease pattern unchanged", () => {
  for (const t of ["v1.0.0-rc.1", "v2-beta", "1.0.0-alpha", "v3.pre1"]) assert.ok(PRERELEASE.test(t), t);
  for (const t of ["v1.0.0", "v2.3", "release-1"]) assert.ok(!PRERELEASE.test(t), t);
});

function fakeReleases(initial: Rel[]) {
  const rels = initial.map((r) => ({ ...r }));
  let next = Math.max(10, ...rels.map((r) => r.id)) + 1;
  const ops: string[] = [];
  const outputs: Record<string, string> = {};
  const hooks: { afterCreate?: () => void; beforeUpdate?: () => void; afterUpdate?: () => void } = {};
  let failed = "";
  const core = {
    info: () => {}, notice: () => {}, warning: (m: string) => ops.push(`warning ${m}`), setFailed: (m: string) => { failed = m; },
    setOutput: (k: string, v: string) => { outputs[k] = String(v); },
  };
  const github = {
    paginate: async () => rels.map((r) => ({ ...r })),
    rest: {
      repos: {
        listReleases: () => {},
        createRelease: async (p: { tag_name: string; draft: boolean; prerelease: boolean }) => {
          const r = { id: next++, tag_name: p.tag_name, draft: p.draft, prerelease: p.prerelease, html_url: "u", body: "notes" };
          rels.push(r); ops.push(`create ${r.id}`); hooks.afterCreate?.();
          return { data: { ...r } };
        },
        deleteRelease: async (p: { release_id: number }) => { rels.splice(rels.findIndex((r) => r.id === p.release_id), 1); ops.push(`delete ${p.release_id}`); },
        getRelease: async (p: { release_id: number }) => ({ data: { ...rels.find((r) => r.id === p.release_id)! } }),
        updateRelease: async (p: { release_id: number; body: string; draft: boolean }) => {
          hooks.beforeUpdate?.();
          const r = rels.find((x) => x.id === p.release_id)!;
          r.body = p.body; r.draft = p.draft; ops.push(`update ${p.release_id}`);
          hooks.afterUpdate?.();
        },
      },
    },
  };
  const ctx = { core, github, exec: {}, context: { repo: { owner: "planeodev", repo: "docker-voting-app-example" }, serverUrl: "https://github.com", runId: 77 } };
  return { rels, ops, outputs, hooks, ctx, failed: () => failed };
}
async function withEnv(vars: Record<string, string>, fn: () => Promise<void>) {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) { saved[k] = process.env[k]; process.env[k] = vars[k]; }
  try { await fn(); } finally { for (const k of Object.keys(vars)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
}

test("findOrCreate: reuses an existing DRAFT (getReleaseByTag would have missed it)", async () => {
  const f = fakeReleases([R(3, "v1.2.0", true)]);
  await withEnv({ TAG_NAME: "v1.2.0", RELEASE_DEDUPE_PAUSE_MS: "0" }, () => findOrCreate(f.ctx as never));
  assert.deepEqual(f.ops, []);
  assert.equal(f.outputs.release_id, "3");
  assert.equal(f.outputs.release_created, "false");
  assert.equal(f.outputs.release_draft, "true");
});

test("findOrCreate: none → creates a draft; a concurrent run's lower draft wins and ours is deleted", async () => {
  const f = fakeReleases([R(1, "v0.9.0", false)]);
  f.hooks.afterCreate = () => { f.rels.push(R(5, "v1.2.0", true)); }; // the other workflow's draft (lower id than ours: 11)
  await withEnv({ TAG_NAME: "v1.2.0", RELEASE_DEDUPE_PAUSE_MS: "0" }, () => findOrCreate(f.ctx as never));
  assert.deepEqual(f.ops, ["create 11", "delete 11"]);
  assert.equal(f.outputs.release_id, "5");
  assert.equal(f.outputs.release_created, "false");
  assert.deepEqual(f.rels.filter((r) => r.tag_name === "v1.2.0").map((r) => r.id), [5]);
});

test("findOrCreate: none and no race → our draft, created=true; missing tag fails", async () => {
  const f = fakeReleases([]);
  await withEnv({ TAG_NAME: "v2.0.0-rc.1", RELEASE_DEDUPE_PAUSE_MS: "0" }, () => findOrCreate(f.ctx as never));
  assert.deepEqual(f.ops, ["create 11"]);
  assert.equal(f.outputs.release_created, "true");
  assert.equal(f.outputs.release_prerelease, "true");
  const g = fakeReleases([]);
  await withEnv({ TAG_NAME: "" }, () => findOrCreate(g.ctx as never));
  assert.match(g.failed(), /did not provide an effective_ref tag/);
});

// ── R2 ───────────────────────────────────────────────────────────────────────────────────────────────────────────
const IN = (suffix: string, report = `# 🔏 Build attestation — release build · \`v1\`\n\nreport of ${suffix || "root"}`): SectionIn => ({
  tag: "v1.2.0", image: `ghcr.io/planeodev/docker-voting-app-example${suffix ? "/" + suffix : ""}`, digest: `sha256:${"a".repeat(64)}`,
  subject: `ghcr.io/planeodev/docker-voting-app-example${suffix ? "/" + suffix : ""}@sha256:${"a".repeat(64)}`, report,
  serverUrl: "https://github.com", owner: "planeodev", repo: "docker-voting-app-example", runId: 77, suffix,
});

/** The OLD inline step's body computation, verbatim (the oracle for single-image byte compatibility). */
function legacyBody(currentBody: string, env: { tag: string; image: string; digest: string; subject: string; report: string }, ctx = { serverUrl: "https://github.com", owner: "planeodev", repo: "docker-voting-app-example", runId: 77 }) {
  const { owner, repo } = ctx;
  const tag = env.tag;
  const repositoryUrl = `${ctx.serverUrl}/${owner}/${repo}`;
  const tagUrl = `${repositoryUrl}/releases/tag/${encodeURIComponent(tag)}`;
  const packageUrl = `${repositoryUrl}/pkgs/container/${encodeURIComponent(repo)}`;
  const workflowRunUrl = `${repositoryUrl}/actions/runs/${ctx.runId}`;
  const markerStart = "<!-- slsa-report:start -->";
  const markerEnd = "<!-- slsa-report:end -->";
  const slsaSection = `${markerStart}
## 🛡️ SLSA verification

| Property | Value |
|---|---|
| Status | ✅ Verified |
| Tag | [\`${tag}\`](${tagUrl}) |
| Container package | [\`${env.image}\`](${packageUrl}) |
| Digest | \`${env.digest}\` |
| Subject | \`${env.subject}\` |
| Workflow run | [View verification run](${workflowRunUrl}) |

${env.report || ""}

${markerEnd}`;
  const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const existingSection = new RegExp(`${escapeRegex(markerStart)}[\\s\\S]*?${escapeRegex(markerEnd)}`, "m");
  return existingSection.test(currentBody) ? currentBody.replace(existingSection, slsaSection) : `${currentBody.trimEnd()}

${slsaSection}`.trim();
}

test("single image (no suffix): section and body are byte-for-byte the old step's", () => {
  const i = IN("");
  for (const start of ["", "## What's Changed\n* x by @y\n", `notes\n\n${legacyBody("", i)}\n\ntrailer`]) {
    assert.equal(upsertSlsaSection(start, "", slsaSection(i)), legacyBody(start, i), JSON.stringify(start.slice(0, 30)));
  }
  assert.deepEqual(slsaMarkers(""), { key: "", start: "<!-- slsa-report:start -->", end: "<!-- slsa-report:end -->" });
});

test("several images: each upserts only its own section; order sorted by suffix; reruns replace in place", () => {
  let b = "## What's Changed\n* thing\n";
  for (const s of ["worker", "vote", "seed", "result"]) b = upsertSlsaSection(b, s, slsaSection(IN(s)));
  assert.deepEqual(sectionKeys(b), ["result", "seed", "vote", "worker"]);
  assert.ok(b.startsWith("## What's Changed\n* thing\n\n<!-- slsa-report:result:start -->"));
  // a rerun of vote replaces only vote's section
  const again = upsertSlsaSection(b, "vote", slsaSection(IN("vote", "NEW vote report")));
  assert.deepEqual(sectionKeys(again), ["result", "seed", "vote", "worker"]);
  assert.match(again, /NEW vote report/);
  assert.doesNotMatch(again, /report of vote/);
  for (const s of ["result", "seed", "worker"]) assert.match(again, new RegExp(`report of ${s}`));
  // the unsuffixed section sorts first
  const withRoot = upsertSlsaSection(again, "", slsaSection(IN("")));
  assert.deepEqual(sectionKeys(withRoot), ["", "result", "seed", "vote", "worker"]);
  assert.match(slsaSection(IN("vote")), /\| Container package \| \[`ghcr\.io\/planeodev\/docker-voting-app-example\/vote`\]\(https:\/\/github\.com\/planeodev\/docker-voting-app-example\/pkgs\/container\/docker-voting-app-example%2Fvote\) \|/);
});

test("markers: normalised like docker-meta; a hostile suffix cannot forge another image's end marker", () => {
  assert.equal(slsaMarkers("/Vote/").start, "<!-- slsa-report:vote:start -->");
  assert.equal(slsaMarkers("a-->b\n").start, "<!-- slsa-report:ab:start -->");
  assert.equal(slsaMarkers("x y:z").key, "x-y-z");
  // a report that contains `$&` / `$1` stays literal (the old string replace would have expanded it)
  const b = upsertSlsaSection(upsertSlsaSection("", "vote", slsaSection(IN("vote"))), "vote", slsaSection(IN("vote", "cost $& and $1")));
  assert.match(b, /cost \$& and \$1/);
});

test("publish: upserts this image's section, keeps the others, publishes (draft: false)", async () => {
  const other = upsertSlsaSection("notes", "worker", slsaSection(IN("worker")));
  const f = fakeReleases([{ ...R(5, "v1.2.0", true), body: other }]);
  await withEnv({ RELEASE_ID: "5", TAG_NAME: "v1.2.0", IMAGE: IN("vote").image, DIGEST: IN("vote").digest, SUBJECT: IN("vote").subject, SLSA_REPORT: "vote report", IMAGE_SUFFIX: "vote", RELEASE_RETRY_PAUSE_MS: "0" }, () => publish(f.ctx as never));
  assert.equal(f.failed(), "");
  assert.deepEqual(f.ops, ["update 5"]);
  assert.deepEqual(sectionKeys(f.rels[0].body!), ["vote", "worker"]);
  assert.equal(f.rels[0].draft, false);
});

test("publish: the body changed between read and update → re-read and merge; dropped after update → rewritten", async () => {
  const f = fakeReleases([{ ...R(5, "v1.2.0", true), body: "notes" }]);
  // 1st: another image lands its section between our read and our pre-update re-read
  let reads = 0;
  const get = f.ctx.github.rest.repos.getRelease;
  f.ctx.github.rest.repos.getRelease = async (p: { release_id: number }) => {
    if (++reads === 2) f.rels[0].body = upsertSlsaSection(f.rels[0].body, "worker", slsaSection(IN("worker")));
    return get(p);
  };
  // 2nd: right after our first update, a stale writer overwrites the body without our section
  let clobbered = false;
  f.hooks.afterUpdate = () => {
    if (clobbered) return;
    clobbered = true;
    f.rels[0].body = upsertSlsaSection(upsertSlsaSection("notes", "worker", slsaSection(IN("worker"))), "seed", slsaSection(IN("seed")));
  };
  await withEnv({ RELEASE_ID: "5", TAG_NAME: "v1.2.0", IMAGE: "i", DIGEST: "d", SUBJECT: "s", SLSA_REPORT: "vote report", IMAGE_SUFFIX: "vote", RELEASE_RETRY_PAUSE_MS: "0" }, () => publish(f.ctx as never));
  assert.equal(f.failed(), "");
  assert.deepEqual(sectionKeys(f.rels[0].body!), ["seed", "vote", "worker"]);
  assert.match(f.rels[0].body!, /vote report/);
  assert.match(f.rels[0].body!, /slsa-report:worker:start/);
  assert.deepEqual(f.ops.filter((o) => o.startsWith("update")), ["update 5", "update 5"]);
});

test("publish: wrong tag or a bad id fails, as before", async () => {
  const f = fakeReleases([{ ...R(5, "v9", true), body: "" }]);
  await withEnv({ RELEASE_ID: "5", TAG_NAME: "v1.2.0", IMAGE_SUFFIX: "", RELEASE_RETRY_PAUSE_MS: "0" }, () => publish(f.ctx as never));
  assert.match(f.failed(), /does not match the verified tag v1\.2\.0/);
  const g = fakeReleases([]);
  await withEnv({ RELEASE_ID: "x", TAG_NAME: "v1" }, () => publish(g.ctx as never));
  assert.match(g.failed(), /Invalid GitHub Release ID/);
});
