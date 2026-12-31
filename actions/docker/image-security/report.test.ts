// Self-test for the report formatter — `node --test actions/docker/image-security/` (Node 24+,
// native TypeScript type stripping; node:test + node:assert only, no dependencies).
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildReport, parseTrivyVersion, esc, findingUrl, keeperLinks } from "./report.ts";
import { repoOf, artifactNameOf } from "./resolve.ts";
import { commentBody } from "./comment.ts";
import { buildVulnPredicate } from "./predicate.ts";

const sbom = {
  packages: [
    { SPDXID: "SPDXRef-DocumentRoot", name: "root" },
    { SPDXID: "SPDXRef-c", name: "img", primaryPackagePurpose: "CONTAINER" },
    { SPDXID: "SPDXRef-1", name: "google.golang.org/grpc", versionInfo: "v1.54.0", externalRefs: [{ referenceLocator: "pkg:golang/google.golang.org/grpc@v1.54.0" }] },
    { SPDXID: "SPDXRef-2", name: "openssl", versionInfo: "3.0.8-r0", externalRefs: [{ referenceLocator: "pkg:apk/alpine/openssl@3.0.8-r0" }] },
  ],
};
const trivy = {
  Results: [
    { Vulnerabilities: [
      { VulnerabilityID: "CVE-1", PkgName: "google.golang.org/grpc", InstalledVersion: "v1.54.0", FixedVersion: "1.79.3", Severity: "CRITICAL" },
      { VulnerabilityID: "CVE-2", PkgName: "stdlib", InstalledVersion: "1.20.3", FixedVersion: "", Severity: "CRITICAL" },
      { VulnerabilityID: "CVE-3", PkgName: "x", InstalledVersion: "1", FixedVersion: "2", Severity: "HIGH" },
    ] },
    { Vulnerabilities: [ // OS packages (apk) — the second Result trivy emits for an image's OS layer
      { VulnerabilityID: "CVE-4", PkgName: "openssl", InstalledVersion: "3.0.8-r0", FixedVersion: "3.0.15-r0", Severity: "MEDIUM" },
    ] },
    { Vulnerabilities: null },
  ],
};
const base = { sbom, trivy, image: "ghcr.io/o/r/svc:main", digest: "sha256:abc", revision: "deadbeef", sbomOrigin: "build attestation (GitHub, verified)" };

test("policy-fail at CRITICAL; Vionix format; OS packages counted", () => {
  const r = buildReport({ ...base, threshold: "CRITICAL", ignoreUnfixed: false });
  assert.equal(r.status, "policy-fail");
  assert.equal(r.blocking.length, 2);
  assert.deepEqual(r.counts, { CRITICAL: 2, HIGH: 1, MEDIUM: 1, LOW: 0, UNKNOWN: 0 });
  assert.equal(r.fixable.CRITICAL, 1);
  assert.equal(r.packageCount, 2); // root + CONTAINER excluded
  assert.match(r.md, /^# :jigsaw: SBOM Report\n\n## :whale: ghcr\.io\/o\/r\/svc:main\n/);
  assert.match(r.md, /\|apk\|/); assert.match(r.md, /\|golang\|/);
  assert.match(r.md, /## :shield: Vulnerabilities — :x: policy-fail/);
  assert.match(r.md, /\|CVE-2\|stdlib\|1\.20\.3\|—\|—\|\|/); // plain id (not a CVE-yyyy-nnnn), no fix, no target
});

test("ignore-unfixed drops unfixed findings from the gate only", () => {
  const r = buildReport({ ...base, threshold: "CRITICAL", ignoreUnfixed: true });
  assert.equal(r.status, "policy-fail");
  assert.equal(r.blocking.length, 1);
  assert.equal(r.counts.CRITICAL, 2); // still reported
  assert.match(r.md, /fail on CRITICAL or above, fixed only/);
});

test("pass when nothing reaches the threshold; NONE is report-only", () => {
  const clean = { Results: [{ Vulnerabilities: [{ VulnerabilityID: "CVE-9", PkgName: "x", Severity: "LOW", FixedVersion: "2" }] }] };
  assert.equal(buildReport({ ...base, trivy: clean, threshold: "CRITICAL", ignoreUnfixed: false }).status, "pass");
  const none = buildReport({ ...base, threshold: "NONE", ignoreUnfixed: false });
  assert.equal(none.status, "pass");
  assert.match(none.md, /\* Policy: report only/);
});

test("bad threshold is rejected", () => {
  assert.throws(() => buildReport({ ...base, threshold: "SEVERE", ignoreUnfixed: false }), /severity-threshold must be one of/);
});

test("repoOf strips tag/digest, keeps registry ports", () => {
  assert.equal(repoOf("ghcr.io/o/r/svc:main"), "ghcr.io/o/r/svc");
  assert.equal(repoOf("ghcr.io/o/r/svc@sha256:abc"), "ghcr.io/o/r/svc");
  assert.equal(repoOf("localhost:5000/svc:1"), "localhost:5000/svc");
  assert.equal(repoOf("localhost:5000/svc"), "localhost:5000/svc");
});

import { declaresOs, mergeResults } from "./os.ts";
test("OS: detects an SBOM that declares the OS; merges OS results", () => {
  assert.equal(declaresOs({ packages: [{ primaryPackagePurpose: "OPERATING-SYSTEM" }] }), true);
  assert.equal(declaresOs(sbom), false);
  const m = mergeResults({ Results: [{ Class: "lang-pkgs", Vulnerabilities: [] }] }, { Results: [{ Class: "os-pkgs", Vulnerabilities: [{}] }] });
  assert.equal(m.Results?.length, 2);
  assert.equal(m.Results?.[1].Class, "os-pkgs");
});

// ---- the full reporter ----
const scanner = { version: "0.74.0", dbVersion: "2", dbUpdatedAt: "2026-12-30T06:00:00Z", dbNextUpdate: "2026-12-30T12:00:00Z" };
const rich = {
  Results: [
    { Target: "sbom.spdx.json", Type: "gobinary", Vulnerabilities: [
      { VulnerabilityID: "CVE-2025-11111", PkgName: "google.golang.org/grpc", InstalledVersion: "v1.54.0", FixedVersion: "1.79.3", Severity: "CRITICAL", Title: "grpc auth bypass", PrimaryURL: "https://github.com/advisories/GHSA-aaaa" },
      { VulnerabilityID: "CVE-2025-22222", PkgName: "google.golang.org/grpc", InstalledVersion: "v1.54.0", FixedVersion: "1.79.3", Severity: "HIGH", Title: "grpc dos", PrimaryURL: "http://insecure.example/x" },
      { VulnerabilityID: "GHSA-bbbb-cccc-dddd", PkgName: "x", InstalledVersion: "1", FixedVersion: "", Severity: "LOW", Title: "plain id", PrimaryURL: "" },
      { VulnerabilityID: "CVE-2025-33333", PkgName: "openssl", InstalledVersion: "3.0", FixedVersion: "3.1", Severity: "MEDIUM", Title: "evil | `x` <script>alert(1)</script>\nnext", PrimaryURL: "" },
    ] },
    { Target: "alpine 3.18", Type: "alpine", Vulnerabilities: [
      // same (id, pkg, installed) as above in a second Result: shown once
      { VulnerabilityID: "CVE-2025-11111", PkgName: "google.golang.org/grpc", InstalledVersion: "v1.54.0", FixedVersion: "1.79.3", Severity: "CRITICAL" },
    ] },
  ],
};
const full = { ...base, trivy: rich, scanner, ignoreUnfixed: false };

test("threshold NONE still lists every finding, per severity, every group closed", () => {
  const r = buildReport({ ...full, threshold: "NONE" });
  assert.equal(r.status, "pass");
  assert.match(r.md, /<details>\n  <summary>CRITICAL — 1 finding\(s\)<\/summary>/);
  assert.match(r.md, /<details>\n  <summary>HIGH — 1 finding\(s\)<\/summary>/);
  assert.match(r.md, /<details>\n  <summary>MEDIUM — 1 finding\(s\)<\/summary>/);
  assert.match(r.md, /\|ID\|Package\|Installed\|Fixed\|Target \/ Type\|Title\|/);
  assert.match(r.md, /\* Gate: pass — report only, nothing blocks/);
  assert.match(r.md, /\|CRITICAL\|1\|1\|0\|/); // total / fixable / unfixed
  assert.match(r.md, /\|LOW\|1\|0\|1\|/);
  assert.equal(r.md.match(/CVE-2025-11111/g)?.length, 1); // the duplicate in the second Result is dropped
});

test("id links: https PrimaryURL, else avd for CVE-*, else plain; http is not linked", () => {
  const r = buildReport({ ...full, threshold: "NONE" });
  assert.match(r.md, /\|\[CVE-2025-11111\]\(https:\/\/github\.com\/advisories\/GHSA-aaaa\)\|google\.golang\.org\/grpc\|v1\.54\.0\|1\.79\.3\|sbom\.spdx\.json \(gobinary\)\|grpc auth bypass\|/);
  assert.match(r.md, /\|\[CVE-2025-22222\]\(https:\/\/avd\.aquasec\.com\/nvd\/cve-2025-22222\)\|/);
  assert.match(r.md, /\|GHSA-bbbb-cccc-dddd\|x\|1\|—\|/);
  assert.equal(findingUrl("CVE-2025-1", "javascript:alert(1)"), "");
  assert.equal(findingUrl("CVE-2025-1234", "https://a.example/p(1)"), "https://a.example/p%281%29");
});

test("identical (id, package, installed) is listed once; sorted by severity, package, id", () => {
  const r = buildReport({ ...full, threshold: "NONE" });
  assert.equal(r.counts.CRITICAL, 1);
  const order = ["CVE-2025-11111", "CVE-2025-22222", "CVE-2025-33333", "GHSA-bbbb-cccc-dddd"].map((id) => r.md.indexOf(`[${id}]`) >= 0 ? r.md.indexOf(`[${id}]`) : r.md.indexOf(`|${id}|`));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
});

test("escapes | backticks <script> and newlines of untrusted Trivy strings", () => {
  const r = buildReport({ ...full, threshold: "NONE" });
  assert.ok(!r.md.includes("<script>"), "raw <script> must not survive");
  assert.match(r.md, /evil \\\| \\`x\\` &lt;script&gt;alert\(1\)&lt;\/script&gt; next/);
  assert.equal(esc("a|b`c<d>e\nf[g](h)"), "a\\|b\\`c&lt;d&gt;e f\\[g\\](h)");
  const evilImage = buildReport({ ...full, image: "ghcr.io/o/<img>|x:1", threshold: "NONE" });
  assert.ok(!evilImage.md.includes("<img>"));
});

test("top fixes group by package + fixed version", () => {
  const r = buildReport({ ...full, threshold: "NONE" });
  assert.match(r.md, /### Top fixes\n\n\* upgrade google\.golang\.org\/grpc to ≥ 1\.79\.3 fixes 2 \(1 critical, 1 high\)\n\* upgrade openssl to ≥ 3\.1 fixes 1 \(0 critical, 0 high\)/);
  assert.ok(!/upgrade x to/.test(r.md), "unfixed findings are not in the top fixes");
});

test("header carries Trivy and DB versions; unknown when the version file is missing", () => {
  const r = buildReport({ ...full, threshold: "NONE" });
  assert.match(r.md, /\* Scanner: Trivy 0\.74\.0 · vulnerability DB version 2, updated 2026-12-30T06:00:00Z, next update 2026-12-30T12:00:00Z/);
  const u = buildReport({ ...base, trivy: rich, threshold: "NONE", ignoreUnfixed: false }); // no scanner given
  assert.match(u.md, /\* Scanner: Trivy unknown · vulnerability DB version unknown, updated unknown, next update unknown/);
  assert.deepEqual(parseTrivyVersion(undefined), parseTrivyVersion("not json"));
  assert.deepEqual(parseTrivyVersion('{"Version":"0.74.0","VulnerabilityDB":{"Version":2,"UpdatedAt":"u","NextUpdate":"n"}}'),
    { version: "0.74.0", dbVersion: "2", dbUpdatedAt: "u", dbNextUpdate: "n" });
});

test("Artifact Keeper section: present for https, absent without keeper-url and for http", () => {
  const withKeeper = buildReport({ ...full, threshold: "NONE", keeperUrl: "https://artifactkeeper.platform.planeo.dev/", keeperRepository: "docker-planeo-dev" });
  assert.match(withKeeper.md, /## :link: Artifact Keeper/);
  assert.match(withKeeper.md, /\(https:\/\/artifactkeeper\.platform\.planeo\.dev\/security\/findings\?severity=CRITICAL&group_by=artifact\)/);
  assert.match(withKeeper.md, /\(https:\/\/artifactkeeper\.platform\.planeo\.dev\/security\/findings\?severity=HIGH&group_by=artifact\)/);
  assert.match(withKeeper.md, /\(https:\/\/artifactkeeper\.platform\.planeo\.dev\/security\/scans\)/);
  assert.match(withKeeper.md, /\(https:\/\/artifactkeeper\.platform\.planeo\.dev\/packages\?search=o%2Fr%2Fsvc&format=docker&repository=docker-planeo-dev\)/);
  assert.match(withKeeper.md, /\(https:\/\/artifactkeeper\.platform\.planeo\.dev\/repositories\/docker-planeo-dev\)/);
  assert.match(withKeeper.md, /Keeper shows data for this image only once it is stored in or proxied through a Keeper repository\./);
  const none = buildReport({ ...full, threshold: "NONE" });
  assert.ok(!none.md.includes("Artifact Keeper"));
  const http = buildReport({ ...full, threshold: "NONE", keeperUrl: "http://artifactkeeper.platform.planeo.dev" });
  assert.ok(!http.md.includes("Artifact Keeper"));
  assert.equal(http.warnings.length, 1);
  assert.match(http.warnings[0], /keeper-url must be a plain https URL/);
  assert.equal(keeperLinks("https://u:p@k.example", "", "i").lines.length, 0);
  assert.ok(!keeperLinks("https://k.example", "", "ghcr.io/o/r:1").lines.join("\n").includes("repository="));
  assert.equal(keeperLinks("https://k.example", "bad repo!", "ghcr.io/o/r:1").warning !== undefined, true);
});

function manyVulns(n: number) {
  const vs = [];
  for (let i = 0; i < n; i++) {
    const sev = i < 3 ? "CRITICAL" : i < 10 ? "HIGH" : i % 2 ? "MEDIUM" : "LOW";
    vs.push({ VulnerabilityID: `CVE-2025-${String(i).padStart(5, "0")}`, PkgName: `pkg-${i}`, InstalledVersion: "1.0", FixedVersion: "2.0", Severity: sev, Title: "t".repeat(90), PrimaryURL: `https://example.test/${i}` });
  }
  return { Results: [{ Target: "t", Type: "apk", Vulnerabilities: vs }] };
}

test("over the size limit: lowest severities are dropped first, CRITICAL rows stay, the remainder is counted", () => {
  const r = buildReport({ ...base, trivy: manyVulns(1500), scanner, threshold: "NONE", ignoreUnfixed: false, artifactName: "image-security-report-svc-abc" });
  assert.ok(r.md.length <= 60000, `markdown is ${r.md.length} chars`);
  for (let i = 0; i < 3; i++) assert.match(r.md, new RegExp(`\\[CVE-2025-0000${i}\\]`));
  assert.ok(r.omitted > 0);
  assert.match(r.md, /… \d+ more finding\(s\) in the `image-security-report-svc-abc` artifact/);
  assert.match(r.md, /\|CRITICAL\|3\|/); // the severity table keeps the real totals
  assert.match(r.md, /<summary>LOW — \d+ finding\(s\)<\/summary>/); // the section is still announced
  assert.equal(r.counts.LOW + r.counts.MEDIUM, 1490);
});

test("a small report is never truncated", () => {
  const r = buildReport({ ...full, threshold: "NONE" });
  assert.equal(r.omitted, 0);
  assert.ok(!r.md.includes("more finding(s)"));
});

test("PR comment: marker first, run URL last (https only)", () => {
  const b = commentBody("<!-- m -->", "# r\n", "https://github.com/o/r/actions/runs/7");
  assert.ok(b.startsWith("<!-- m -->\n# r"));
  assert.match(b, /\[Workflow run\]\(https:\/\/github\.com\/o\/r\/actions\/runs\/7\)\n$/);
  assert.ok(!commentBody("<!-- m -->", "# r", "javascript:x").includes("Workflow run"));
});

test("artifact name is unique per image and a legal artifact name", () => {
  const a = artifactNameOf("ghcr.io/o/r/svc", "sha256:" + "ab".repeat(32));
  assert.equal(a, "image-security-report-ghcr.io-o-r-svc-abababababab");
  assert.notEqual(a, artifactNameOf("ghcr.io/o/r/other", "sha256:" + "ab".repeat(32)));
  assert.ok(!/["':<>|*?\\/\r\n]/.test(artifactNameOf('x"y:z<>|*?/\\', "sha256:00")));
});

test("vuln predicate has the cosign vuln/v1 shape", () => {
  const p = buildVulnPredicate({ trivy: rich, versionJson: '{"Version":"0.74.0","VulnerabilityDB":{"Version":2,"UpdatedAt":"2026-12-30T06:00:00Z"}}',
    scanStartedOn: "2026-12-30T07:00:00.000Z", scanFinishedOn: "2026-12-30T07:01:00.000Z", runUrl: "https://github.com/o/r/actions/runs/7", eventId: "7-1", builderId: "https://github.com/b@s" }) as any;
  assert.deepEqual(Object.keys(p).sort(), ["invocation", "metadata", "scanner"]);
  assert.deepEqual(p.invocation, { parameters: null, uri: "https://github.com/o/r/actions/runs/7", event_id: "7-1", "builder.id": "https://github.com/b@s" });
  assert.equal(p.scanner.version, "0.74.0");
  assert.equal(p.scanner.uri, "pkg:github/aquasecurity/trivy@0.74.0");
  assert.equal(p.scanner.db.version, "2 (updated 2026-12-30T06:00:00Z)");
  assert.equal(p.scanner.result, rich);
  assert.deepEqual(p.metadata, { scanStartedOn: "2026-12-30T07:00:00.000Z", scanFinishedOn: "2026-12-30T07:01:00.000Z" });
  const bare = buildVulnPredicate({ trivy: {}, runUrl: "", eventId: "", builderId: "" }) as any;
  assert.equal(bare.scanner.version, "unknown");
  assert.ok(!Number.isNaN(Date.parse(bare.metadata.scanStartedOn)));
});

test("findings are collapsed: no group is open, the headings and the severity table stay visible", () => {
  const r = buildReport({ ...full, threshold: "NONE" });
  assert.ok(!r.md.includes("<details open"), "no <details open> anywhere");
  for (const sev of ["CRITICAL", "HIGH", "MEDIUM", "LOW"]) assert.match(r.md, new RegExp(`<details>\\n  <summary>${sev} — 1 finding\\(s\\)</summary>`));
  // the summary table and the top fixes are outside every <details>
  const firstDetailsAfterVulns = r.md.indexOf("<details>", r.md.indexOf("## :shield:"));
  assert.ok(r.md.indexOf("|Severity|Total|Fixable|Unfixed|") < firstDetailsAfterVulns);
  assert.ok(r.md.indexOf("### Top fixes") < firstDetailsAfterVulns);
  // every <details> is closed by a </details>
  assert.equal(r.md.match(/<details>/g)?.length, r.md.match(/<\/details>/g)?.length);
});

test("truncation keeps working with the collapsed markup: balanced <details>, within the limit, remainder counted", () => {
  const r = buildReport({ ...base, trivy: manyVulns(3000), scanner, threshold: "NONE", ignoreUnfixed: false });
  assert.ok(r.md.length <= 60000, `markdown is ${r.md.length} chars`);
  assert.ok(!r.md.includes("<details open"));
  assert.equal(r.md.match(/<details>/g)?.length, r.md.match(/<\/details>/g)?.length);
  assert.ok(r.omitted > 0);
  assert.match(r.md, /<summary>CRITICAL — 3 finding\(s\)<\/summary>/);
  assert.match(r.md, /… \d+ more finding\(s\) in the `image-security-report` artifact/);
});

test("card parts: 🧾 SBOM + 🛡️ Vulnerability scan, collapsed, within CARD_MAX_CHARS, same counts", async () => {
  const { CARD_MAX_CHARS } = await import("./report.ts");
  const r = buildReport({ ...base, trivy: manyVulns(3000), scanner, threshold: "NONE", ignoreUnfixed: false, maxChars: CARD_MAX_CHARS });
  assert.ok(r.card.sbom.startsWith("## 🧾 SBOM\n"));
  assert.match(r.card.sbom, /\* Image: /);
  assert.match(r.card.sbom, /<summary>Dependencies<\/summary>/);
  assert.ok(!r.card.sbom.includes(":shield:"));
  assert.ok(r.card.vulns.startsWith("## 🛡️ Vulnerability scan — :white_check_mark: pass\n"));
  assert.match(r.card.vulns, /\|Severity\|Total\|Fixable\|Unfixed\|/);
  assert.ok(!r.card.vulns.includes("<details open"));
  assert.ok(!/^# /m.test(r.card.sbom + r.card.vulns), "no H1 inside the card sections");
  assert.ok(r.card.sbom.length + r.card.vulns.length <= CARD_MAX_CHARS, `${r.card.sbom.length + r.card.vulns.length}`);
  assert.ok(r.omitted > 0);
});

test("card parts: the Keeper block is demoted to ###", () => {
  const r = buildReport({ ...full, threshold: "NONE", keeperUrl: "https://keeper.example" });
  assert.match(r.card.vulns, /^### :link: Artifact Keeper$/m);
  assert.match(r.md, /^## :link: Artifact Keeper$/m); // the run summary / timeline comment is unchanged
});

test("PR comment, card layout: writes the sbom + vulnerability-scan sections only; timeline marker untouched", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { fakeGithub } = await import("../pr-card/fake-github.ts");
  const { parseSections, upsertCardSections } = await import("../pr-card/card.ts");
  const { default: runComment } = await import("./comment.ts");
  const dir = mkdtempSync(join(tmpdir(), "card-"));
  const r = buildReport({ ...full, threshold: "NONE" });
  writeFileSync(join(dir, "sbom.md"), r.card.sbom);
  writeFileSync(join(dir, "vulns.md"), r.card.vulns);
  const timeline = { id: 3, body: "<!-- image-security:ghcr.io/o/r/vote/pr/14 -->\nold", user: { type: "Bot" } };
  const card = { id: 4, body: upsertCardSections(undefined, "vote", [["build-attestation", "## 🔏 Build attestation\n\nz"]]), user: { type: "Bot" } };
  const g = fakeGithub([timeline, card]);
  const env: Record<string, string> = { PR_COMMENT_LAYOUT: "card", IMAGE_SUFFIX: "vote", REPO: "ghcr.io/o/r/vote/pr/14", OUT_CARD_SBOM_MD: join(dir, "sbom.md"), OUT_CARD_VULNS_MD: join(dir, "vulns.md"), GITHUB_RUN_ID: "9" };
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) { saved[k] = process.env[k]; process.env[k] = env[k]; }
  try {
    await runComment({ core: { info: () => {}, warning: () => {} }, github: g.github, context: { payload: { pull_request: { number: 14 } }, repo: { owner: "o", repo: "r" } } } as never);
  } finally { for (const k of Object.keys(env)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
  assert.equal(g.comments.find((c) => c.id === 3)!.body, timeline.body);
  const b = g.comments.find((c) => c.id === 4)!.body;
  assert.deepEqual(parseSections(b).map((x) => x.name), ["sbom", "vulnerability-scan", "build-attestation"]);
  assert.match(b, /\[Scan run\]\(https:\/\/github\.com\/o\/r\/actions\/runs\/9\)/);
});
