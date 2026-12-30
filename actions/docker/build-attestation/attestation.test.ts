// node --test actions/docker/build-attestation/attestation.test.ts
// Fixture: fixtures/gh-attestation-verify.synthetic.json — SYNTHETIC (redacted shape of `gh attestation verify
// --format json`, gh 2.101.0; made-up digest). Not a verifiable attestation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildSection, classifyLevel, fenced, markerFor, packageUrl, parseCosignVerify, parseGhVerify, parseTrustedSigners,
  rekorFromEntry, shellCommand, shQuote, stampLedger, upsertSection, attestationUrl, CAVEAT,
  DEFAULT_TRUSTED_SIGNERS, SECTION_START, SECTION_END, type Cert, type SectionInput,
} from "./attestation.ts";
import runReport, { pickTarget } from "./run.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIX = JSON.parse(readFileSync(join(HERE, "fixtures/gh-attestation-verify.synthetic.json"), "utf8"));
const PROV = parseGhVerify(JSON.stringify(FIX.provenance))[0];
const SBOM = parseGhVerify(JSON.stringify(FIX.sbom))[0];
const DIGEST = `sha256:${"5e".repeat(32)}`;
const IMAGE = "ghcr.io/planeodev/docker-voting-app-example/result/pr/14";
const SUBJECT = `${IMAGE}@${DIGEST}`;
const SIGNER = DEFAULT_TRUSTED_SIGNERS[0];
const REPO = "planeodev/docker-voting-app-example";
const T = DEFAULT_TRUSTED_SIGNERS;
const L3CERT: Cert = PROV.cert;

const base = (o: Partial<SectionInput> = {}): SectionInput => ({
  subject: SUBJECT, repository: REPO, signerWorkflow: SIGNER, trusted: T, declaredLevel: "2", mode: "github", status: "verified",
  provenance: PROV, sbom: SBOM, provenanceUrl: `https://github.com/${REPO}/attestations/88902391`, ...o,
});

test("fixture parses: certificate claims + the bundle's first tlog entry", () => {
  assert.equal(PROV.predicateType, "https://slsa.dev/provenance/v1");
  assert.equal(SBOM.predicateType, "https://spdx.dev/Document/v2.3");
  assert.equal(PROV.cert.runnerEnvironment, "github-hosted");
  assert.match(PROV.cert.buildSignerURI!, /^https:\/\/github\.com\/ohanalabs-ai\/github-platform\/\.github\/workflows\/docker-multiarch-cicd\.yaml@[0-9a-f]{40}$/);
  assert.equal(String(PROV.tlog?.logIndex), "4650824601");
  assert.deepEqual(parseGhVerify("not json"), []);
  assert.deepEqual(parseGhVerify("{}"), []);
});

test("level: L0 / L1 / L2 / L3", () => {
  assert.equal(classifyLevel(undefined, T).level, "L0");
  assert.equal(classifyLevel({ ...L3CERT, runnerEnvironment: "self-hosted" }, T).level, "L1");
  assert.equal(classifyLevel({ ...L3CERT, runnerEnvironment: undefined }, T).level, "L1");
  assert.equal(classifyLevel({ ...L3CERT, buildSignerURI: "https://github.com/someone/else/.github/workflows/b.yaml@abc" }, T).level, "L2");
  const l3 = classifyLevel(L3CERT, T);
  assert.equal(l3.level, "L3");
  assert.match(l3.reason, /allow-listed reusable workflow/);
});

test("level: signer == config is not L3; a signer prefix attack is not L3; an all-invalid allow-list fails closed", () => {
  const same = `https://github.com/${SIGNER}@refs/heads/main`;
  assert.equal(classifyLevel({ ...L3CERT, buildSignerURI: `https://github.com/${SIGNER}@${"a".repeat(40)}`, buildConfigURI: same }, T).level, "L2");
  assert.equal(classifyLevel({ ...L3CERT, buildConfigURI: "" }, T).level, "L2");
  assert.equal(classifyLevel({ ...L3CERT, buildSignerURI: `https://github.com/${SIGNER}.evil@${"a".repeat(40)}` }, T).level, "L2");
  assert.equal(classifyLevel({ ...L3CERT, buildSignerURI: `https://github.com/${SIGNER}/x@${"a".repeat(40)}` }, T).level, "L2");
  assert.equal(classifyLevel({ ...L3CERT, buildSignerURI: `https://github.com.evil.example/${SIGNER}@x` }, T).level, "L2");
  assert.deepEqual(parseTrustedSigners(""), T);
  assert.deepEqual(parseTrustedSigners("not a workflow, ../x"), []);
  assert.equal(classifyLevel(L3CERT, parseTrustedSigners("not a workflow")).level, "L2");
  assert.deepEqual(parseTrustedSigners(`${SIGNER}\nacme/ci/.github/workflows/build.yml`), [SIGNER, "acme/ci/.github/workflows/build.yml"]);
});

test("level: the predicate is never consulted — a cosign verification without runner claims stays L1", () => {
  const cos = parseCosignVerify(JSON.stringify([{ critical: {}, optional: { Issuer: "https://token.actions.githubusercontent.com", Subject: `https://github.com/${SIGNER}@refs/heads/main`, Bundle: { Payload: { logIndex: 123, integratedTime: 1798634580, logID: "c0d23d6ad406973f9559f3ba2d1ca01f84147d8ffc5b8445c224f98b9591801d" } } } }]));
  assert.equal(cos.length, 1);
  assert.equal(classifyLevel(cos[0].cert, T).level, "L1");
  assert.equal(rekorFromEntry(cos[0].tlog).kind, "public");
});

test("rekor: public-good entry → search.sigstore.dev link; unknown log id → no link; missing entry → no entry", () => {
  const pub = rekorFromEntry(PROV.tlog);
  assert.equal(pub.kind, "public");
  assert.equal(pub.url, "https://search.sigstore.dev/?logIndex=4650824601");
  assert.match(pub.text, /integrated 2026-12-30T\d\d:\d\d:\d\d\.000Z/);
  const priv = rekorFromEntry({ logIndex: "77", logId: { keyId: "AAAA" }, integratedTime: "1" });
  assert.equal(priv.kind, "private");
  assert.equal(priv.url, "");
  assert.match(priv.text, /private log — no public link/);
  assert.doesNotMatch(priv.text, /sigstore\.dev/);
  assert.equal(rekorFromEntry(undefined).text, "no transparency-log entry available");
  assert.equal(rekorFromEntry({ logIndex: "1; rm -rf /", logId: { keyId: "wNI9atQGlz+VWfO6LRygH4QUfY/8W4RFwiT5i5WRgB0=" } }).kind, "none");
});

test("stamp: tlog none / public / private lines", () => {
  const s = { ran: true, stamped: true, tlogIndex: "", rekorUrl: "", publicKey: "" };
  assert.equal(stampLedger({ ...s, tlog: "none" }).text, "not logged (tlog: none)");
  const p = stampLedger({ ...s, tlog: "public", tlogIndex: "99" });
  assert.equal(p.url, "https://search.sigstore.dev/?logIndex=99");
  assert.match(stampLedger({ ...s, tlog: "public" }).text, /no transparency-log entry available/);
  const v = stampLedger({ ...s, tlog: "private", tlogIndex: "12", rekorUrl: "https://rekor.internal.example" });
  assert.equal(v.kind, "private");
  assert.match(v.text, /^log index 12 in \[https:\/\/rekor\.internal\.example\/\]\(https:\/\/rekor\.internal\.example\/\) — private log — no public link$/);
  const cred = stampLedger({ ...s, tlog: "private", tlogIndex: "12", rekorUrl: "https://user:pw@rekor.internal.example" });
  assert.doesNotMatch(cred.text, /pw@/);
  assert.match(cred.text, /not a plain https URL/);
  assert.doesNotMatch(stampLedger({ ...s, tlog: "private", tlogIndex: "12", rekorUrl: "http://rekor.internal" }).text, /http:\/\//);
});

test("shell quoting: one builder; a ' in a value survives a POSIX shell round trip", () => {
  assert.equal(shQuote("plain/value:1@sha256"), "plain/value:1@sha256");
  assert.equal(shQuote("it's"), `'it'\\''s'`);
  assert.equal(shQuote("^https://x@"), `'^https://x@'`);
  assert.equal(shQuote("$(id)"), `'$(id)'`);
  const cmd = shellCommand(["gh", "attestation", "verify", "oci://img'; touch /tmp/pwn; '@sha256:x", "--repo", "a/b"]);
  assert.equal(cmd, `gh attestation verify 'oci://img'\\''; touch /tmp/pwn; '\\''@sha256:x' --repo a/b`);
  assert.match(shellCommand(["gh", "x", "a\nb"]), /^# gh x … omitted/);
  const hostile = ["it's", "$(id)", "a b", "`x`", "^https://x@", "'"];
  const echoed = execFileSync("/bin/sh", ["-c", `printf '%s\\n' ${hostile.map(shQuote).join(" ")}`], { encoding: "utf8" });
  assert.deepEqual(echoed.split("\n").slice(0, -1), hostile);
});

test("fenced(): a value with backticks cannot close the code block", () => {
  const f = fenced("sh", "echo '```'");
  assert.ok(f.startsWith("````sh\n") && f.endsWith("\n````"));
});

test("markdown: a hostile image name / ref is escaped (|, newlines, backticks, ](javascript:)", () => {
  const evil = "ghcr.io/x/y|z`\n# pwn](javascript:alert(1))";
  const r = buildSection(base({
    subject: `${evil}@${DIGEST}`,
    provenance: { ...PROV, cert: { ...PROV.cert, buildConfigURI: "https://github.com/a/b/.github/workflows/c.yaml@refs/heads/x|`y`\n](javascript:alert(1))", runInvocationURI: "javascript:alert(1)" } },
  }));
  for (const line of r.md.split("\n").filter((l) => l.startsWith("| Image") || l.startsWith("| Workflow") || l.startsWith("| Run "))) {
    assert.equal(line.replace(/\\\|/g, "").split("|").length, 4, `exactly two cells: ${line}`);
    assert.doesNotMatch(line, /(^|[^\\])\]\(javascript:/, line);
    assert.doesNotMatch(line, /(^|[^\\])\[/, line);
  }
  assert.match(r.md, /\| Image \| ghcr\.io\/x\/y\\\|z\\` # pwn\\\]\(javascript:alert\(1\)\) \|/, "a value with a backtick is plain escaped text, not a broken code span");
  assert.doesNotMatch(r.md, /\n# pwn/);
  assert.match(r.md, /\\\|z\\`/);
  assert.match(r.md, /\| Run \| `javascript:alert\(1\)` \|/);
  // the verify commands quote the hostile subject, inside a fence it cannot close
  assert.match(r.md, /# gh attestation verify … omitted: a value contains control characters/);
  assert.match(buildSection(base({ subject: `ghcr.io/x/y|z\`a@${DIGEST}` })).md, /gh attestation verify 'oci:\/\/ghcr\.io\/x\/y\|z`a@/);
});

test("section: the full shape from the synthetic fixture (public repo, L3)", () => {
  const r = buildSection(base());
  assert.ok(r.md.startsWith("# 🔏 Build attestation\n"));
  assert.equal((r.md.match(/^# /gm) || []).length, 1);
  assert.equal(r.level, "L3");
  assert.match(r.md, /\*\*Detected SLSA Build Level:\*\* L3/);
  assert.match(r.md, /\*\*Declared SLSA Build Level:\*\* L2 — \*\*differs from the detected level L3\*\*/);
  assert.ok(r.md.includes(CAVEAT));
  assert.doesNotMatch(r.md, /compliant|certified|quantum-proof/i);
  assert.match(r.md, /\[Provenance #88902391\]\(https:\/\/github\.com\/planeodev\/docker-voting-app-example\/attestations\/88902391\)/);
  assert.match(r.md, /SBOM \(attestation page URL not reported by the build step\)/);
  assert.match(r.md, /\[Rekor log index 4650824601\]\(https:\/\/search\.sigstore\.dev\/\?logIndex=4650824601\)/);
  assert.match(r.md, /\[Rekor log index 4650831074\]/);
  assert.match(r.md, /\| Image \| \[ghcr\.io\/planeodev\/docker-voting-app-example\/result\/pr\/14\]\(https:\/\/github\.com\/orgs\/planeodev\/packages\/container\/package\/docker-voting-app-example%2Fresult%2Fpr%2F14\) \|/);
  assert.match(r.md, /\| Commit \| \[`562f687`\]\(https:\/\/github\.com\/planeodev\/docker-voting-app-example\/commit\/562f687c079a054d19904abbe939d451eecc6252\) \|/);
  assert.match(r.md, /\| Runner environment \| `github-hosted` \|/);
  assert.match(r.md, /\| Source visibility \| `public` \|/);
  assert.match(r.md, /gh attestation verify oci:\/\/ghcr\.io\/planeodev\/docker-voting-app-example\/result\/pr\/14@sha256:(5e)+ --repo planeodev\/docker-voting-app-example --signer-workflow ohanalabs-ai\/github-platform\/\.github\/workflows\/docker-multiarch-cicd\.yaml\n/);
  assert.match(r.md, /--predicate-type https:\/\/spdx\.dev\/Document\/v2\.3/);
  assert.match(r.md, /rekor-cli get --log-index 4650824601/);
  assert.deepEqual(r.attestationUrls, [{ kind: "provenance", url: `https://github.com/${REPO}/attestations/88902391` }]);
  assert.deepEqual(r.rekorLogIndexes, [{ kind: "provenance", logIndex: "4650824601", log: "public" }, { kind: "sbom", logIndex: "4650831074", log: "public" }]);
});

test("section: not attested / failed / fork / cosign / stamp / attester lines; nothing invented", () => {
  const none = buildSection(base({ mode: "none", status: "not-attested", provenance: undefined, sbom: undefined, provenanceUrl: "" }));
  assert.equal(none.level, "L0");
  assert.match(none.md, /❕ not attested \(informational\)/);
  assert.match(none.md, /attestation-mode` resolved to `none`/);
  assert.doesNotMatch(none.md, /sigstore\.dev|gh attestation verify/);
  assert.match(none.md, /\| Commit \| _not available — no verified certificate_ \|/);
  const failed = buildSection(base({ status: "failed", provenance: undefined, sbom: undefined }));
  assert.equal(failed.level, "L0");
  assert.match(failed.md, /❌ verification failed/);
  assert.match(failed.md, /no transparency-log entry available/);
  const fork = buildSection(base({ status: "not-attested", forkPr: true, provenance: undefined, sbom: undefined }));
  assert.match(fork.md, /fork pull request/);
  assert.doesNotMatch(fork.md, /gh attestation verify/);
  const cos = buildSection(base({ mode: "cosign", sbom: undefined, provenance: { ...PROV, source: "cosign" } }));
  assert.match(cos.md, /cosign verify --certificate-identity-regexp '\^https:\/\/github\.com\/ohanalabs-ai\/github-platform\/\.github\/workflows\/docker-multiarch-cicd\.yaml@' --certificate-oidc-issuer https:\/\/token\.actions\.githubusercontent\.com /);
  assert.match(cos.md, /cosign verify-attestation --type slsaprovenance1 /);
  const stamp = (tlog: "none" | "public" | "private", tlogIndex = "") => buildSection(base({ stamp: { ran: true, stamped: true, tlog, tlogIndex, rekorUrl: "https://rekor.internal.example", publicKey: "cosign.pub" } })).md;
  assert.match(stamp("none"), /cosign verify --key cosign\.pub --new-bundle-format=false --insecure-ignore-tlog=true /);
  assert.match(stamp("none"), /not logged \(tlog: none\)/);
  const pub = stamp("public", "42");
  assert.match(pub, /cosign verify --key cosign\.pub --new-bundle-format=false ghcr/);
  assert.match(pub, /rekor-cli get --log-index 42/);
  assert.match(stamp("private", "7"), /--rekor-url https:\/\/rekor\.internal\.example\//);
  const notStamped = buildSection(base({ stamp: { ran: true, stamped: false, tlog: "public", tlogIndex: "", rekorUrl: "", publicKey: "" } })).md;
  assert.match(notStamped, /not produced for this digest/);
  assert.doesNotMatch(notStamped, /cosign verify --key/);
  const att = buildSection(base({ attester: { requested: true } })).md;
  assert.match(att, /result is \*\*not\*\* known here/);
  assert.doesNotMatch(buildSection(base()).md, /slsa-framework attester/);
});

test("helpers: attestation URL allow-list, package URL, marker, sticky-section upsert", () => {
  assert.equal(attestationUrl(`https://github.com/${REPO}/attestations/1`, REPO), `https://github.com/${REPO}/attestations/1`);
  assert.equal(attestationUrl("https://github.com/other/repo/attestations/1", REPO), "");
  assert.equal(attestationUrl(`https://github.com/${REPO}/attestations/1)](javascript:x`, REPO), "");
  assert.equal(packageUrl("docker.io/library/x"), "");
  assert.equal(markerFor(""), "<!-- docker-meta -->");
  assert.equal(markerFor("result"), "<!-- docker-meta: result -->");
  assert.equal(markerFor("a-->b"), "<!-- docker-meta: ab -->");
  const m = markerFor("vote");
  const created = upsertSection(undefined, m, "# 🔏 Build attestation\nA");
  assert.equal(created, `${m}\n${SECTION_START}\n# 🔏 Build attestation\nA\n${SECTION_END}\n`);
  const meta = `${m}\n## Docker image metadata\n| x |`;
  const appended = upsertSection(meta, m, "S1");
  assert.ok(appended.startsWith(meta) && appended.includes(`${SECTION_START}\nS1\n${SECTION_END}`));
  const replaced = upsertSection(appended, m, "S2");
  assert.ok(replaced.includes("S2") && !replaced.includes("S1") && replaced.startsWith(meta));
  assert.equal((replaced.match(/build-attestation:start/g) || []).length, 1);
});

test("pickTarget: release > ref > pr, only image@sha256 subjects", () => {
  const sub = (s: string) => ({ result: "success", outputs: { image_subject: s, image_ref: s } });
  assert.equal(pickTarget({ "pr-build": sub(SUBJECT) })?.buildType, "pr");
  assert.equal(pickTarget({ "pr-build": { result: "skipped" }, "ref-build": sub(SUBJECT) })?.buildType, "ref");
  assert.equal(pickTarget({ "ref-build": sub(SUBJECT), "release-build": sub(SUBJECT) })?.buildType, "release");
  assert.equal(pickTarget({ "ref-build": sub(`${IMAGE}:latest`) }), undefined);
  assert.equal(pickTarget({ "ref-build": { result: "failure", outputs: { image_subject: SUBJECT } } }), undefined);
});

// ── run(): fake core / exec / github (no network) ──
function harness(o: { ghExit?: number; event?: string; head?: string; comments?: Array<{ id: number; body: string; user: { type: string } }> } = {}) {
  const out: Record<string, string> = {};
  const summary: string[] = [];
  const calls: string[][] = [];
  const writes: Array<{ op: string; body: string }> = [];
  let failed = "";
  const core = {
    getInput: () => "", setOutput: (k: string, v: string | number) => { out[k] = String(v); }, setFailed: (m: string) => { failed = m; },
    addPath: () => {}, info: () => {}, notice: () => {}, warning: () => {}, error: () => {},
    summary: { addRaw: (t: string) => { summary.push(t); return { write: async () => undefined }; } },
  };
  const exec = {
    exec: async () => 0,
    getExecOutput: async (cmd: string, args: string[] = []) => {
      calls.push([cmd, ...args]);
      if ((o.ghExit ?? 0) !== 0) return { exitCode: o.ghExit!, stdout: "", stderr: "HTTP 404: Not Found" };
      const sbom = args.includes("--predicate-type");
      return { exitCode: 0, stdout: JSON.stringify(sbom ? FIX.sbom : FIX.provenance), stderr: "" };
    },
  };
  const github = {
    paginate: async () => o.comments || [],
    rest: { issues: {
      listComments: () => {},
      updateComment: async (p: { body: string }) => { writes.push({ op: "update", body: p.body }); },
      createComment: async (p: { body: string }) => { writes.push({ op: "create", body: p.body }); },
    } },
  };
  const context = {
    repo: { owner: "planeodev", repo: "docker-voting-app-example" }, eventName: o.event || "pull_request", serverUrl: "https://github.com", runId: 7,
    payload: { pull_request: { number: 14, head: { repo: { full_name: o.head || REPO } } } },
  };
  return { out, summary, calls, writes, failed: () => failed, ctx: { core, exec, github, context } };
}
const ENV_KEYS = ["NEEDS", "ATTEST_MODE", "PUSH_ATTESTATIONS", "SIGNER_WORKFLOW", "TRUSTED_SIGNERS", "DECLARED_LEVEL", "FAIL_ON_UNVERIFIED", "SCAN_MODE", "TLOG", "REKOR_URL", "PUBLIC_KEY", "SLSA_ATTESTER", "PR_IMAGE_SUFFIX", "VERIFY_RETRIES", "VERIFY_RETRY_SECONDS"];
async function withEnv(vars: Record<string, string>, fn: () => Promise<void>) {
  const saved: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  Object.assign(process.env, vars);
  try { await fn(); } finally { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
}
const PR_NEEDS = JSON.stringify({ "pr-build": { result: "success", outputs: { image_ref: SUBJECT, provenance_attestation_url: `https://github.com/${REPO}/attestations/88902391` } }, "scan-attest": { result: "skipped", outputs: {} } });
const RUN_ENV = { NEEDS: PR_NEEDS, ATTEST_MODE: "github", PUSH_ATTESTATIONS: "true", SIGNER_WORKFLOW: SIGNER, DECLARED_LEVEL: "2", SCAN_MODE: "none", PR_IMAGE_SUFFIX: "result", VERIFY_RETRY_SECONDS: "0" };

test("run: PR build — verifies with gh (token via env, not argv), L3, one sticky comment section", async () => {
  const meta = { id: 5, body: "<!-- docker-meta: result -->\n## Docker image metadata", user: { type: "Bot" } };
  const h = harness({ comments: [meta] });
  await withEnv(RUN_ENV, () => runReport(h.ctx as never));
  assert.equal(h.failed(), "");
  assert.equal(h.out.level, "L3");
  assert.equal(h.out.status, "verified");
  assert.equal(h.out.verified, "true");
  assert.equal(h.out.attested_by, "github");
  assert.deepEqual(JSON.parse(h.out["rekor-log-indexes"]).map((x: { logIndex: string }) => x.logIndex), ["4650824601", "4650831074"]);
  assert.equal(JSON.parse(h.out["attestation-urls"]).length, 1);
  assert.deepEqual(h.calls[0], ["gh", "attestation", "verify", `oci://${SUBJECT}`, "--repo", REPO, "--signer-workflow", SIGNER, "--format", "json"]);
  assert.ok(!h.calls.flat().some((a) => /token|ghp_|ghs_/i.test(a)));
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0].op, "update");
  assert.ok(h.writes[0].body.startsWith(meta.body) && h.writes[0].body.includes("# 🔏 Build attestation"));
  assert.ok(h.summary[0].startsWith("# 🔏 Build attestation"));
});

test("run: fork PR — ❕, no gh call, no comment, never fails", async () => {
  const h = harness({ head: "evil/fork" });
  await withEnv(RUN_ENV, () => runReport(h.ctx as never));
  assert.equal(h.failed(), "");
  assert.equal(h.out.status, "not-attested");
  assert.equal(h.calls.length, 0);
  assert.equal(h.writes.length, 0);
});

test("run: an expected attestation that does not verify → ❌ and the job fails (after the report is written)", async () => {
  const h = harness({ ghExit: 1 });
  await withEnv({ ...RUN_ENV, VERIFY_RETRIES: "2" }, () => runReport(h.ctx as never));
  assert.equal(h.out.status, "failed");
  assert.equal(h.out.level, "L0");
  assert.equal(h.calls.length, 2, "retried");
  assert.match(h.failed(), /Provenance verification failed/);
  assert.equal(h.summary.length, 1);
  const soft = harness({ ghExit: 1 });
  await withEnv({ ...RUN_ENV, VERIFY_RETRIES: "1", FAIL_ON_UNVERIFIED: "false" }, () => runReport(soft.ctx as never));
  assert.equal(soft.failed(), "");
});

test("run: attestation-mode none → ❕ informational; a bad declared level is refused", async () => {
  const h = harness();
  await withEnv({ ...RUN_ENV, ATTEST_MODE: "none", PUSH_ATTESTATIONS: "false" }, () => runReport(h.ctx as never));
  assert.equal(h.failed(), "");
  assert.equal(h.out.status, "not-attested");
  assert.equal(h.calls.length, 0);
  const b = harness();
  await withEnv({ ...RUN_ENV, DECLARED_LEVEL: "4" }, () => runReport(b.ctx as never));
  assert.match(b.failed(), /slsa-build-level must be 1, 2 or 3/);
});

test("run: merged-PR ref build updates the ref-build comment; the embedded stamp's tlog index is reported", async () => {
  const needs = JSON.stringify({
    "pr-build": { result: "skipped", outputs: {} },
    "ref-build": { result: "success", outputs: { image_subject: SUBJECT, comment_enabled: "true", pr_number: "14", image_suffix: "result" } },
    "scan-attest": { result: "success", outputs: { stamped: "true", "tlog-index": "99" } },
  });
  const h = harness({ event: "pull_request", comments: [] });
  await withEnv({ ...RUN_ENV, NEEDS: needs, SCAN_MODE: "scan-attest", TLOG: "public", PUBLIC_KEY: "https://example.invalid/k.pub" }, () => runReport(h.ctx as never));
  assert.equal(h.failed(), "");
  assert.equal(h.writes[0].op, "create");
  assert.ok(h.writes[0].body.startsWith("<!-- docker-meta: result -->\n"));
  assert.match(h.out.markdown, /Planeo deploy stamp/);
  assert.match(h.out.markdown, /search\.sigstore\.dev\/\?logIndex=99/);
  assert.ok(JSON.parse(h.out["rekor-log-indexes"]).some((x: { kind: string; logIndex: string }) => x.kind === "deploy-stamp" && x.logIndex === "99"));
});
