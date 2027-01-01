import { test } from "node:test";
import assert from "node:assert/strict";
import {
  I32_MAX, LIMITS, SCHEMA, addArtifactsArgs, artifactSpec, buildMetadata, buildNumber, clean, createArgs, decide, digestHex,
  imageArtifact, jobsFromApi, looksSecret, parseArtifacts, parseBuildId, prepareUpdate, sha256Hex, skipReason, startedAt,
  statusFromNeeds, summaryMarkdown, updateArgs,
} from "./record.ts";
import { akEnv } from "../../run.ts";

const HEX = "a".repeat(64);
const ID = "0b9c6f0e-1d2a-4c3b-9e8f-7a6b5c4d3e2f";
const TOKEN = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJyZXBvOm9yZy9hcHAifQ.c2ln";

const fakeCore = () => {
  const out: Record<string, string> = {};
  const md: string[] = [];
  const failed: string[] = [];
  return {
    out, md, failed,
    core: {
      setOutput: (k: string, v: string | number) => { out[k] = String(v); },
      setFailed: (m: string) => { failed.push(m); },
      setSecret: () => {},
      addPath: () => {},
      info: () => {},
      summary: { addRaw(s: string) { md.push(s); return this; }, async write() {} },
    },
  };
};

const withEnv = async (vars: Record<string, string>, fn: () => Promise<void>) => {
  const old: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) { old[k] = process.env[k]; process.env[k] = v; }
  try { await fn(); } finally { for (const [k, v] of Object.entries(old)) v === undefined ? delete process.env[k] : (process.env[k] = v); }
};

test("create: argv is --flag=value, the name comes after --, and no token is ever on it", () => {
  const args = createArgs({
    name: "org/app/ci", number: 42, agent: "github-actions", startedAt: "2026-12-31T10:00:00Z",
    vcsUrl: "https://github.com/org/app", vcsRevision: "ABCDEF1234567", vcsBranch: "main", vcsMessage: "fix: bug",
    metadata: '{"schema":"build-record.v1","run_id":52752025742}',
  });
  assert.deepEqual(args, [
    "builds", "create", "--number=42", "--agent=github-actions", "--started-at=2026-12-31T10:00:00Z",
    "--vcs-url=https://github.com/org/app", "--vcs-revision=abcdef1234567", "--vcs-branch=main", "--vcs-message=fix: bug",
    '--metadata={"schema":"build-record.v1","run_id":52752025742}', "--", "org/app/ci",
  ]);
  // the token reaches ak only through its environment (run.ts akEnv), never argv
  const env = akEnv({ PATH: "/bin", INPUT_TOKEN: TOKEN }, "https://keeper.example.com", TOKEN, "json");
  assert.equal(env.AK_TOKEN, TOKEN);
  assert.equal(env.INPUT_TOKEN, undefined);
  for (const a of [...args, ...updateArgs(ID, "success", "2026-12-31T10:05:00Z"), ...addArtifactsArgs(ID, parseArtifacts(`app:docker-local/org/app:${HEX}:1:image`))]) {
    assert.ok(!a.includes(TOKEN), "no argument carries the token");
  }
  // optional flags are omitted, not sent empty
  assert.deepEqual(createArgs({ name: "n", number: "7" }), ["builds", "create", "--number=7", "--", "n"]);
});

test("create: a credential in any field is refused, the metadata must be a JSON object", () => {
  assert.throws(() => createArgs({ name: "n", number: 1, vcsMessage: `token ${TOKEN}` }), /credential/);
  assert.throws(() => createArgs({ name: "n", number: 1, metadata: `{"x":"ghp_${"A".repeat(36)}"}` }), /credential/);
  assert.throws(() => createArgs({ name: "n", number: 1, metadata: '{"vault":"secret/data/ci/keeper"}' }), /Vault path/);
  assert.throws(() => createArgs({ name: "n", number: 1, metadata: "[1]" }), /JSON object/);
  assert.throws(() => createArgs({ name: "n", number: 1, metadata: "{nope" }), /not valid JSON/);
  assert.throws(() => createArgs({ name: "n", number: 1, vcsUrl: "https://user:pw@github.com/org/app" }), /credentials/);
  assert.throws(() => createArgs({ name: "n", number: 1, vcsUrl: "http://github.com/org/app" }), /https/);
  assert.throws(() => createArgs({ name: "n", number: 1, startedAt: "yesterday" }), /RFC 3339/);
  assert.throws(() => createArgs({ name: "n", number: 1, vcsRevision: "main; rm -rf /" }), /commit SHA/);
  assert.throws(() => createArgs({ name: "  ", number: 1 }), /name is empty/);
  assert.ok(looksSecret("hvs.CAESIJ" + "x".repeat(30)));
  assert.ok(!looksSecret("refs/heads/main"));
});

test("build number: github.run_number fits Keeper's i32; github.run_id does not and is refused", () => {
  assert.equal(buildNumber("1234"), 1234);
  assert.equal(buildNumber(I32_MAX), I32_MAX);
  assert.throws(() => buildNumber("52752025742"), /run_number|i32/); // a real run_id: 11 digits
  assert.throws(() => buildNumber(String(I32_MAX + 1)), /i32/);
  assert.throws(() => buildNumber("0"), /outside/);
  assert.throws(() => buildNumber("-1"), /positive integer/);
  assert.throws(() => buildNumber("1e3"), /positive integer/);
  assert.throws(() => buildNumber(""), /positive integer/);
});

test("digest: 64 hex characters, no sha256: prefix in a spec; a build's sha256:<hex> output is normalized", () => {
  assert.equal(sha256Hex(HEX.toUpperCase()), HEX);
  assert.throws(() => sha256Hex(`sha256:${HEX}`), /without the 'sha256:' prefix/);
  assert.throws(() => sha256Hex("a".repeat(63)), /64 hex/);
  assert.throws(() => sha256Hex("g".repeat(64)), /64 hex/);
  assert.equal(digestHex(`sha256:${HEX}`), HEX);
  assert.throws(() => parseArtifacts(`app:path:sha256:${HEX}:10`), /without the 'sha256:' prefix/);
  assert.throws(() => parseArtifacts(`app:path:${"b".repeat(40)}:10`), /64 hex/);
});

test("artifacts: JSON array (specs or objects) or one spec per line; specs split back exactly", () => {
  const fromLines = parseArtifacts(`# comment\napp.tar:generic-local/org/app.tar:${HEX}:1024\n\nlib:generic-local/lib:${HEX}:0:core\n`);
  assert.equal(fromLines.length, 2);
  assert.equal(artifactSpec(fromLines[0]), `app.tar:generic-local/org/app.tar:${HEX}:1024`);
  assert.equal(artifactSpec(fromLines[1]), `lib:generic-local/lib:${HEX}:0:core`);
  const fromJson = parseArtifacts(JSON.stringify([{ name: "app", path: "docker-local/org/app", sha256: HEX, size_bytes: 5, module: "image" }, `x:y:${HEX}:1`]));
  assert.deepEqual(addArtifactsArgs(ID, fromJson), ["builds", "add-artifacts", ID, `--artifact=app:docker-local/org/app:${HEX}:5:image`, `--artifact=x:y:${HEX}:1`]);
  assert.throws(() => parseArtifacts(""), /empty/);
  assert.throws(() => parseArtifacts("[]"), /no artifact/);
  assert.throws(() => parseArtifacts(`a:b:${HEX}:-1`), /non-negative/);
  assert.throws(() => parseArtifacts(`a:b:${HEX}`), /name:path:sha256:size_bytes/);
  assert.throws(() => parseArtifacts(JSON.stringify(Array(LIMITS.artifacts + 1).fill(`a:b:${HEX}:1`))), /over the cap/);
  assert.throws(() => addArtifactsArgs("not-a-uuid", fromLines), /UUID/);
});

test("hostile strings: controls, bidi, ':' and flag-looking values in names and paths", () => {
  assert.throws(() => parseArtifacts(JSON.stringify([{ name: "app\u202e", path: "p", sha256: HEX, size_bytes: 1 }])), /control or bidi/);
  assert.throws(() => parseArtifacts(JSON.stringify([{ name: "app", path: "p\nq", sha256: HEX, size_bytes: 1 }])), /control/);
  assert.throws(() => parseArtifacts(JSON.stringify([{ name: "a:b", path: "p", sha256: HEX, size_bytes: 1 }])), /may not contain ':'/);
  assert.throws(() => parseArtifacts(JSON.stringify([{ name: "a", path: "p".repeat(LIMITS.path + 1), sha256: HEX, size_bytes: 1 }])), /longer than/);
  // a value starting with '-' stays a value: --flag=value, and the name after --
  const args = createArgs({ name: "--help", number: 1, vcsBranch: "--status=success", vcsMessage: "-rf\n\u0007bell\u202e" });
  assert.deepEqual(args.slice(-2), ["--", "--help"]);
  assert.ok(args.includes("--vcs-branch=--status=success"));
  assert.ok(args.includes("--vcs-message=-rf\nbell"), "controls and bidi overrides are removed, newlines kept");
  const dash = addArtifactsArgs(ID, parseArtifacts(`-x:--path:${HEX}:1`));
  assert.equal(dash[3], `--artifact=-x:--path:${HEX}:1`);
  assert.equal(clean("a\u0000b\tc\r\nd", 100), "ab c d");
  assert.equal(Array.from(clean("😀".repeat(300), LIMITS.name)).length, LIMITS.name, "capped by code points");
  // markdown: a job name cannot break out of the summary table or inject a link
  const md = summaryMarkdown({ status: "success", jobs: [{ name: "x | [evil](https://e.example) `y`", conclusion: "success", url: "https://github.com/o/r/actions/runs/1/job/2", started_at: null, completed_at: null }] });
  assert.ok(md.includes("x \\| \\[evil\\](https://e.example) \\`y\\`"));
});

test("update: status set and RFC 3339 finish; an empty finished-at is now for a final status", async () => {
  assert.deepEqual(updateArgs(ID, "failed", "2026-12-31T10:05:00.123Z"), ["builds", "update", ID, "--status=failed", "--finished-at=2026-12-31T10:05:00.123Z"]);
  assert.deepEqual(updateArgs(ID, "running"), ["builds", "update", ID, "--status=running"]);
  for (const s of ["pending", "running", "success", "failed", "cancelled"]) assert.equal(updateArgs(ID, s)[3], `--status=${s}`);
  assert.throws(() => updateArgs(ID, "failure"), /status must be one of/);
  assert.throws(() => updateArgs(ID, "success", "2026-13-99"), /RFC 3339/);
  const c = fakeCore();
  await withEnv({ BUILD_ID: ID, STATUS: "success", FINISHED_AT: "" }, () => prepareUpdate({ core: c.core } as never));
  assert.match(JSON.parse(c.out.args)[4], /^--finished-at=\d{4}-\d{2}-\d{2}T/);
});

test("needs-json → status: failure wins, then cancelled; skipped never fails a run; all skipped is cancelled", () => {
  const n = (o: Record<string, string>) => JSON.stringify(Object.fromEntries(Object.entries(o).map(([k, r]) => [k, { result: r, outputs: {} }])));
  assert.equal(statusFromNeeds(n({ docker: "success", scan: "success" })).status, "success");
  assert.equal(statusFromNeeds(n({ "pr-build": "skipped", "ref-build": "success" })).status, "success");
  const f = statusFromNeeds(n({ docker: "success", scan: "failure", attest: "cancelled" }));
  assert.equal(f.status, "failed");
  assert.match(f.reason, /scan/);
  assert.equal(statusFromNeeds(n({ docker: "cancelled", scan: "skipped" })).status, "cancelled");
  assert.equal(statusFromNeeds(n({ docker: "skipped", scan: "skipped" })).status, "cancelled");
  assert.equal(statusFromNeeds(JSON.stringify({ docker: { result: "weird" } })).status, "failed", "an unknown result is not a success");
  assert.equal(statusFromNeeds(JSON.stringify({ docker: {} })).status, "failed");
  assert.throws(() => statusFromNeeds("{}"), /lists no job/);
  assert.throws(() => statusFromNeeds(""), /lists no job/);
  assert.throws(() => statusFromNeeds("[]"), /toJSON\(needs\)/);
  assert.throws(() => statusFromNeeds("x".repeat(LIMITS.needsBytes + 1)), /cap/);
});

const RUN = {
  run_url: "https://github.com/org/app/actions/runs/52752025742/attempts/2", run_id: 52752025742, run_attempt: 2, run_number: 1234,
  workflow_ref: "org/app/.github/workflows/ci.yaml@refs/heads/main", job_workflow_ref: "org/app/.github/workflows/ci.yaml@refs/heads/main",
  event: "push", ref: "refs/heads/main", sha: "b".repeat(40), actor: "dev",
};

test("metadata build-record.v1: run facts, jobs, image, sbom, attestations, scan — run_id is metadata, not the number", () => {
  const jobs = jobsFromApi([
    { name: "docker / 🏗️ build", conclusion: "success", html_url: "https://github.com/org/app/actions/runs/1/job/2", started_at: "2026-12-31T10:01:00Z", completed_at: "2026-12-31T10:04:00Z" },
    { name: "scan", conclusion: null, status: "in_progress", html_url: "javascript:alert(1)", started_at: "2026-12-31T10:00:30Z", completed_at: null },
  ]);
  assert.equal(jobs[1].url, "", "only https job URLs are kept");
  assert.equal(jobs[1].conclusion, "in_progress");
  assert.equal(startedAt(jobs), "2026-12-31T10:00:30Z");
  const m = buildMetadata({
    run: RUN, jobs, imageRef: "ghcr.io/org/app@sha256:" + HEX, imageDigest: "sha256:" + HEX,
    sbomFormat: "spdx-json", sbomSha256: HEX, sbomArtifactName: "sbom",
    attestationsJson: JSON.stringify([{ kind: "slsa-provenance", id: "123", url: "https://github.com/org/app/attestations/123", rekor_log_index: 4654348755, extra: "dropped" }]),
    scanJson: JSON.stringify({ scanner: "trivy", counts: { critical: 0, high: 2 } }),
  });
  const doc = JSON.parse(m.json);
  assert.equal(doc.schema, SCHEMA);
  assert.equal(doc.run_id, 52752025742);
  assert.equal(doc.run_number, 1234);
  assert.equal(doc.jobs.length, 2);
  assert.deepEqual(doc.image, { ref: "ghcr.io/org/app@sha256:" + HEX, digest: "sha256:" + HEX });
  assert.deepEqual(doc.sbom, { format: "spdx-json", sha256: HEX, artifact_name: "sbom" });
  assert.deepEqual(doc.attestations, [{ kind: "slsa-provenance", id: "123", url: "https://github.com/org/app/attestations/123", rekor_log_index: 4654348755 }]);
  assert.deepEqual(doc.scan, { scanner: "trivy", counts: { critical: 0, high: 2 } });
  assert.equal(doc.jobs_truncated, undefined);
  // and the create argv carries the run_number, never the run_id
  const args = createArgs({ name: "org/app/ci", number: doc.run_number, metadata: m.json });
  assert.equal(args[2], "--number=1234");
});

test("metadata cap: every caller JSON is validated and capped; jobs are truncated to fit 64 KiB", () => {
  const base = { run: RUN, jobs: [] };
  assert.throws(() => buildMetadata({ ...base, attestationsJson: "x".repeat(LIMITS.attestationsBytes + 1) }), /cap/);
  assert.throws(() => buildMetadata({ ...base, attestationsJson: "{}" }), /JSON array/);
  assert.throws(() => buildMetadata({ ...base, attestationsJson: JSON.stringify(Array(LIMITS.attestations + 1).fill({ kind: "k", id: "1" })) }), /over the cap/);
  assert.throws(() => buildMetadata({ ...base, attestationsJson: JSON.stringify([{ kind: "k", id: TOKEN }]) }), /credential/);
  assert.throws(() => buildMetadata({ ...base, attestationsJson: JSON.stringify([{ kind: "k", id: "1", rekor_log_index: -3 }]) }), /non-negative/);
  assert.throws(() => buildMetadata({ ...base, scanJson: "x".repeat(LIMITS.scanBytes + 1) }), /cap/);
  assert.throws(() => buildMetadata({ ...base, scanJson: JSON.stringify({ scanner: "t", counts: { "Bad Key": 1 } }) }), /lowercase/);
  assert.throws(() => buildMetadata({ ...base, scanJson: JSON.stringify({ scanner: "t", counts: { high: 1.5 } }) }), /integer/);
  assert.throws(() => buildMetadata({ ...base, sbomSha256: "sha256:" + HEX }), /prefix/);
  const many = Array.from({ length: LIMITS.jobs }, (_, i) => ({ name: `job ${i} ${"x".repeat(150)}`, conclusion: "success", url: `https://github.com/o/r/actions/runs/1/job/${i}`, started_at: "2026-12-31T10:00:00Z", completed_at: "2026-12-31T10:01:00Z" }));
  const m = buildMetadata({ ...base, jobs: many });
  assert.ok(m.bytes <= LIMITS.metadataBytes, `${m.bytes} <= ${LIMITS.metadataBytes}`);
  assert.ok(m.jobsTruncated);
  assert.ok(m.jobsKept > 10 && m.jobsKept < many.length);
  assert.equal(JSON.parse(m.json).jobs_truncated, true);
  assert.doesNotThrow(() => createArgs({ name: "n", number: 1, metadata: m.json }), "a capped metadata is accepted by create");
  assert.throws(() => createArgs({ name: "n", number: 1, metadata: JSON.stringify({ x: "y".repeat(LIMITS.metadataBytes) }) }), /cap/);
});

test("image artifact: name:<keeper repo path>:<digest hex>:<size>:image", () => {
  const a = imageArtifact({ imageRef: `ghcr.io/org/app:1.0@sha256:${HEX}`, keeperPath: "docker-local/org/app", digest: `sha256:${HEX}`, size: "2048" });
  assert.equal(a && artifactSpec(a), `app:docker-local/org/app:${HEX}:2048:image`);
  assert.equal(imageArtifact({}), null);
  assert.throws(() => imageArtifact({ keeperPath: "docker-local/org/app" }), /both/);
  assert.throws(() => imageArtifact({ keeperPath: "docker-local/org/app:1.0", digest: HEX }), /may not contain ':'/);
});

test("ak output: the build id from JSON or quiet output, validated as a UUID", () => {
  assert.equal(parseBuildId(JSON.stringify({ id: ID.toUpperCase(), name: "n", status: "running" })), ID);
  assert.equal(parseBuildId(`${ID}\n`), ID);
  assert.throws(() => parseBuildId(""), /nothing/);
  assert.throws(() => parseBuildId('{"id":"../../etc"}'), /UUID/);
  assert.throws(() => parseBuildId("Recorded build"), /JSON or an id/);
});

test("skip paths: no keeper-url, a fork pull request; a bad URL is an error; skips write the summary", async () => {
  const same = { eventName: "pull_request", headRepo: "org/app", repository: "org/app" };
  assert.match(skipReason({ ...same, keeperUrl: "" }), /keeper-url is empty/);
  assert.match(skipReason({ ...same, keeperUrl: "https://keeper.example.com", headRepo: "fork/app" }), /fork/);
  assert.match(skipReason({ ...same, eventName: "pull_request_target", keeperUrl: "https://keeper.example.com", headRepo: "fork/app" }), /fork/);
  assert.match(skipReason({ ...same, keeperUrl: "https://keeper.example.com", headRepo: "" }), /fork/, "a deleted fork is still a fork");
  assert.equal(skipReason({ ...same, keeperUrl: "https://keeper.example.com" }), "");
  assert.equal(skipReason({ keeperUrl: "https://keeper.example.com", eventName: "push", repository: "org/app" }), "");
  assert.throws(() => skipReason({ ...same, keeperUrl: "http://keeper.example.com" }), /https/);

  const skip = fakeCore();
  await withEnv({ KEEPER_URL: "", EVENT_NAME: "push", REPOSITORY: "org/app", HEAD_REPO: "", NEEDS_JSON: "{}" }, () => decide({ core: skip.core } as never));
  assert.equal(skip.out.record, "false");
  assert.equal(skip.failed.length, 0);
  assert.match(skip.md.join(""), /⏭️ \*\*skipped\*\*: keeper-url is empty/);

  const fork = fakeCore();
  await withEnv({ KEEPER_URL: "https://keeper.example.com", EVENT_NAME: "pull_request", REPOSITORY: "org/app", HEAD_REPO: "fork/app", NEEDS_JSON: "{}" }, () => decide({ core: fork.core } as never));
  assert.equal(fork.out.record, "false");
  assert.match(fork.md.join(""), /fork/);

  const go = fakeCore();
  await withEnv({ KEEPER_URL: "https://keeper.example.com", EVENT_NAME: "push", REPOSITORY: "org/app", HEAD_REPO: "", NEEDS_JSON: JSON.stringify({ docker: { result: "failure" } }) }, () => decide({ core: go.core } as never));
  assert.equal(go.out.record, "true");
  assert.equal(go.out.status, "failed");
  assert.equal(go.md.length, 0, "a recording run summarizes at the end");

  const bad = fakeCore();
  await withEnv({ KEEPER_URL: "https://keeper.example.com", EVENT_NAME: "push", REPOSITORY: "org/app", HEAD_REPO: "", NEEDS_JSON: "{}" }, () => decide({ core: bad.core } as never));
  assert.equal(bad.failed.length, 1);
  assert.match(bad.md.join(""), /❌ \*\*not recorded\*\*/);
});

test("a keeper-url without a token is an error, never a fetch: the caller's job supplies the token", async () => {
  const base = { keeperUrl: "https://keeper.example.com", eventName: "push", repository: "org/app" };
  assert.throws(() => skipReason({ ...base, tokenSet: false }), /keeper-token is empty: the caller's job/);
  assert.equal(skipReason({ ...base, tokenSet: true }), "");
  assert.equal(skipReason({ ...base, keeperUrl: "", tokenSet: false }).length > 0, true, "no url → a skip, not an error");
  assert.match(skipReason({ ...base, eventName: "pull_request", headRepo: "fork/app", tokenSet: false }), /fork/, "a fork skips before the token check");

  const none = fakeCore();
  await withEnv({ KEEPER_URL: "https://keeper.example.com", KEEPER_TOKEN_SET: "false", EVENT_NAME: "push", REPOSITORY: "org/app", HEAD_REPO: "", NEEDS_JSON: "{}" }, () => decide({ core: none.core } as never));
  assert.equal(none.failed.length, 1);
  assert.equal(none.out.record, undefined, "nothing downstream runs");
  assert.match(none.md.join(""), /keeper-token is empty/);
});

test("summary: status, build, steps, jobs; a failed create or update is called out", () => {
  const md = summaryMarkdown({ keeperUrl: "https://keeper.example.com", status: "failed", reason: "failed: scan", name: "org/app/ci", number: "12", buildId: ID, createOutcome: "success", artifactsOutcome: "skipped", updateOutcome: "failure", artifacts: 0, jobs: jobsFromApi([{ name: "scan", conclusion: "failure", html_url: "https://github.com/o/r/actions/runs/1/job/2" }]), metadataBytes: 900 });
  assert.match(md, /❌ `failed` \(failed: scan\)/);
  assert.match(md, /`keeper\.example\.com`/);
  assert.match(md, /\[scan\]\(https:\/\/github\.com\/o\/r\/actions\/runs\/1\/job\/2\) \| ❌ failure/);
  assert.match(md, /stays `running`/);
});
